# ROS Center zero-config setup / upgrade for RouterOS 7.24+ (x86_64)
# Auto-detects LAN bridge, gateway and a free LAN IP. No editing needed.
# Install: WinBox -> Files -> upload ros-center-setup.rsc (and optionally ros-center-ros.tar)
#          -> /import file=ros-center-setup.rsc
# Upgrade: /import again (ros-center/data is preserved, license stays active)

:local VETH "veth-ros-center"
:local NAME "ros-center"
:local IMAGE "backspacem/ros-center:latest"
:local SWITCH_COLLECT "yes"

:if ([/system/device-mode/get container] != true) do={
  /system/device-mode/update container=yes
  :put "Container mode enabled. Cold-reboot the router now, then import this file again."
  :error "REBOOT_REQUIRED"
}

# 1. Detect LAN bridge and its gateway IP
:local lanBridge ""
:local lanIP ""
:local lanPrefix "24"
:local found false
:foreach a in=[/ip/address/find] do={
  :if ($found = false) do={
    :local iface [/ip/address/get $a interface]
    :local cidr [/ip/address/get $a address]
    :local isBridge false
    :if ([:len [/interface/bridge/find name=$iface]] > 0) do={:set isBridge true}
    :local dot [:find $cidr "."]
    :local first ""
    :if ($dot > 0) do={:set first [:pick $cidr 0 $dot]}
    :if (($isBridge = true) && (($first = "10") || ($first = "192") || ($first = "172")) && ($cidr !~ "^169\\.254")) do={
      :set lanBridge $iface
      :set lanIP [:pick $cidr 0 [:find $cidr "/"]]
      :set lanPrefix [:pick $cidr ([:find $cidr "/"] + 1) 99]
      :set found true
    }
  }
}
:if ($found = false) do={:error "No private LAN bridge IP found"}

# 2. Pick a free IP in the same subnet (avoid DHCP pools, leases and ARP)
:local p1 [:find $lanIP "."]
:local p2 [:find $lanIP "." ($p1 + 1)]
:local p3 [:find $lanIP "." ($p2 + 1)]
:local net [:pick $lanIP 0 ($p3 + 1)]
:local cand ""
:for i from=240 to=2 step=-1 do={
  :if ($cand = "") do={
    :local ip ($net . $i)
    :local busy false
    :if ([:len [/ip/address/find address~"$ip/"]] > 0) do={:set busy true}
    :if ([:len [/ip/arp/find address=$ip]] > 0) do={:set busy true}
    :if ([:len [/ip/dhcp-server/lease/find address=$ip]] > 0) do={:set busy true}
    :foreach p in=[/ip/pool/find] do={
      :local rng [/ip/pool/get $p ranges]
      :local dash [:find $rng "-"]
      :if ($dash > 0) do={
        :local sp [:pick $rng 0 $dash]
        :local ep [:pick $rng ($dash + 1) 99]
        :local sp1 [:find $sp "."]
        :local sp2 [:find $sp "." ($sp1 + 1)]
        :local sp3 [:find $sp "." ($sp2 + 1)]
        :local ep1 [:find $ep "."]
        :local ep2 [:find $ep "." ($ep1 + 1)]
        :local ep3 [:find $ep "." ($ep2 + 1)]
        :local sn [:pick $sp 0 ($sp3 + 1)]
        :local en [:pick $ep 0 ($ep3 + 1)]
        :local sl [:tonum [:pick $sp ($sp3 + 1) 99]]
        :local el [:tonum [:pick $ep ($ep3 + 1) 99]]
        :if (($sn = $net) && ($en = $net) && ($i >= $sl) && ($i <= $el)) do={:set busy true}
      }
    }
    :if ($busy = false) do={:set cand $ip}
  }
}
:if ($cand = "") do={:error "No free LAN IP found"}

/container/config/set registry-url=https://registry-1.docker.io tmpdir=ros-center/tmp

# 3. Recreate veth on the detected LAN bridge; clean up stale IPFIX target
:if ([:len [/interface/veth/find name=$VETH]] > 0) do={
  :local oldAddr [/interface/veth/get [find name=$VETH] address]
  :local oldIP [:pick $oldAddr 0 [:find $oldAddr "/"]]
  :do { /ip/traffic-flow/target/remove [find dst-address=$oldIP] } on-error={}
  :do { /interface/bridge/port/remove [find interface=$VETH] } on-error={}
  /interface/veth/remove [find name=$VETH]
}
/interface/veth/add name=$VETH address=($cand . "/" . $lanPrefix) gateway=$lanIP
/interface/bridge/port/add bridge=$lanBridge interface=$VETH

# 4. Environment and persistent data volume
:do { /container/envs/remove [find list=ROS_CENTER_ENV] } on-error={}
/container/envs/add list=ROS_CENTER_ENV key=TZ value=Asia/Shanghai
/container/envs/add list=ROS_CENTER_ENV key=ROS_RESTART_POLICY value=unless-stopped

:do { /container/mounts/remove [find list=ROS_CENTER_DATA] } on-error={}
/container/mounts/add list=ROS_CENTER_DATA src=ros-center/data dst=/app/data

# 5. Recreate container (data volume stays untouched)
:if ([:len [/container/find name=$NAME]] > 0) do={
  :do { /container/stop [find name=$NAME] } on-error={}
  :do { /container/remove [find name=$NAME] } on-error={}
}

:if ([:len [/file/find name=ros-center.tar]] > 0) do={
  /container/add file=ros-center.tar name=$NAME interface=$VETH root-dir=ros-center/image envlists=ROS_CENTER_ENV mountlists=ROS_CENTER_DATA start-on-boot=yes logging=yes
} else={
  :if ([:len [/file/find name=ros-center-ros.tar]] > 0) do={
    /container/add file=ros-center-ros.tar name=$NAME interface=$VETH root-dir=ros-center/image envlists=ROS_CENTER_ENV mountlists=ROS_CENTER_DATA start-on-boot=yes logging=yes
  } else={
    /container/add remote-image=$IMAGE name=$NAME interface=$VETH root-dir=ros-center/image envlists=ROS_CENTER_ENV mountlists=ROS_CENTER_DATA start-on-boot=yes logging=yes
  }
}

# 6. Point DPI collectors to the container IP
:if ($SWITCH_COLLECT = "yes") do={
  /ip/traffic-flow/target/remove [find dst-address=$cand]
  /ip/traffic-flow/target/add dst-address=$cand port=2055 version=ipfix
  :if ([:len [/ip/firewall/mangle/find comment~"ROSDPI"]] > 0) do={
    /ip/firewall/mangle/set [find comment~"ROSDPI"] sniff-target=$cand
  }
}

:put ("ros-center installed: http://" . $cand . ":10086 (LAN bridge=" . $lanBridge . " gateway=" . $lanIP . ")")
