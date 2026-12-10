package dpi

// 分类骨架：17 个应用大类 + 51 个小类 + ASN 归属词表。
//
// 这是固定的 UI 目录结构，不是可订阅的规则数据，因此随代码发布、不与其他规则库一起下载。
// 规则（app → domains/cidrs/ports/asns）全部由识别库下载提供，见 rules/scripts/build_rules.py。
// 小类 id 一旦发布不能删除或改名：历史流量按 app 的 category 归档，改名会让旧数据失去分类。
//
// 生成脚本产出的 curated.yaml 也带同样的骨架（groups/categories/asn_kinds），
// 供其他 ROS-DPI 实现复用；Go 版这里以常量为准，避免每次启动都依赖某一个库在线。
var builtinGroups = map[string]GroupInfo{
	"http":     {Name: "HTTP协议", NameEN: "HTTP & websites"},
	"game":     {Name: "网络游戏", NameEN: "Online games"},
	"tv":       {Name: "网络电视", NameEN: "Video & TV"},
	"p2p":      {Name: "P2P下载", NameEN: "P2P & downloads"},
	"common":   {Name: "常用协议", NameEN: "Common protocols"},
	"im":       {Name: "即时通讯", NameEN: "Messaging"},
	"music":    {Name: "网络音乐", NameEN: "Music"},
	"stock":    {Name: "股票交易", NameEN: "Stock trading"},
	"phone":    {Name: "网络电话", NameEN: "VoIP"},
	"proxy":    {Name: "流量代理", NameEN: "Proxies & VPN"},
	"database": {Name: "数据库", NameEN: "Databases"},
	"mobile":   {Name: "移动应用", NameEN: "Mobile apps"},
	"special":  {Name: "特殊协议", NameEN: "Special protocols"},
	"mining":   {Name: "矿池", NameEN: "Mining pools"},
	"pcdn":     {Name: "PCDN", NameEN: "PCDN"},
	"other":    {Name: "其他", NameEN: "Other"},
	"unknown":  {Name: "未识别", NameEN: "Unknown"},
}

var builtinCategories = map[string]CategoryInfo{
	"web":            {Group: "http", Name: "普通网页", NameEN: "Web (HTTP)"},
	"site":           {Group: "http", Name: "常用网站", NameEN: "Websites & services"},
	"cn_web":         {Group: "http", Name: "国内网站", NameEN: "Chinese websites"},
	"search":         {Group: "http", Name: "搜索门户", NameEN: "Search & portal"},
	"reading":        {Group: "http", Name: "博客阅读", NameEN: "Blogs & reading"},
	"adult":          {Group: "http", Name: "成人内容", NameEN: "Adult"},
	"gambling":       {Group: "http", Name: "赌博博彩", NameEN: "Gambling"},
	"game":           {Group: "game", Name: "游戏平台", NameEN: "Game platforms"},
	"console_game":   {Group: "game", Name: "主机游戏", NameEN: "Console games"},
	"video":          {Group: "tv", Name: "在线视频", NameEN: "Video"},
	"live":           {Group: "tv", Name: "直播", NameEN: "Live streaming"},
	"download":       {Group: "p2p", Name: "下载P2P", NameEN: "Download & P2P"},
	"tls":            {Group: "common", Name: "HTTPS/QUIC", NameEN: "HTTPS & QUIC"},
	"network":        {Group: "common", Name: "网络协议", NameEN: "Network protocol"},
	"mail":           {Group: "common", Name: "电子邮件", NameEN: "Mail"},
	"remote":         {Group: "common", Name: "远程终端", NameEN: "Remote access"},
	"update":         {Group: "common", Name: "软件更新", NameEN: "Software update"},
	"security":       {Group: "common", Name: "网络安全", NameEN: "Security"},
	"cloud":          {Group: "common", Name: "云盘", NameEN: "Cloud storage"},
	"bank":           {Group: "common", Name: "网上银行", NameEN: "Banking"},
	"work":           {Group: "common", Name: "常用办公", NameEN: "Office & collaboration"},
	"dev":            {Group: "common", Name: "开发工具", NameEN: "Developer"},
	"ai":             {Group: "common", Name: "AI 应用", NameEN: "AI"},
	"game_tool":      {Group: "common", Name: "游戏加速器", NameEN: "Game boosters"},
	"selfhost":       {Group: "common", Name: "自建服务", NameEN: "Self-hosted"},
	"cdn":            {Group: "common", Name: "CDN 云服务", NameEN: "CDN & cloud"},
	"ads":            {Group: "common", Name: "广告统计", NameEN: "Ads & analytics"},
	"im":             {Group: "im", Name: "即时通讯", NameEN: "Messaging"},
	"meeting":        {Group: "im", Name: "视频会议", NameEN: "Meetings"},
	"music":          {Group: "music", Name: "音乐音频", NameEN: "Music & audio"},
	"stock":          {Group: "stock", Name: "证券理财", NameEN: "Investing"},
	"voip":           {Group: "phone", Name: "语音通话", NameEN: "Voice & calls"},
	"proxy":          {Group: "proxy", Name: "代理隧道", NameEN: "VPN & tunnels"},
	"database":       {Group: "database", Name: "数据库", NameEN: "Databases"},
	"short_video":    {Group: "mobile", Name: "短视频", NameEN: "Short video"},
	"social":         {Group: "mobile", Name: "移动社交", NameEN: "Social"},
	"app_store":      {Group: "mobile", Name: "应用商店", NameEN: "App stores"},
	"mobile_game":    {Group: "mobile", Name: "手机游戏", NameEN: "Mobile games"},
	"news":           {Group: "mobile", Name: "新闻资讯", NameEN: "News"},
	"shopping":       {Group: "mobile", Name: "网络购物", NameEN: "Shopping"},
	"finance":        {Group: "mobile", Name: "支付", NameEN: "Payments"},
	"travel":         {Group: "mobile", Name: "出行旅游", NameEN: "Travel & maps"},
	"life":           {Group: "mobile", Name: "生活服务", NameEN: "Lifestyle"},
	"education":      {Group: "mobile", Name: "在线教育", NameEN: "Education"},
	"system":         {Group: "mobile", Name: "系统应用", NameEN: "OS services"},
	"iot":            {Group: "special", Name: "智能家居", NameEN: "Smart home"},
	"camera":         {Group: "special", Name: "监控摄像", NameEN: "Cameras"},
	"mining":         {Group: "mining", Name: "矿池", NameEN: "Mining pools"},
	"pcdn":           {Group: "pcdn", Name: "PCDN", NameEN: "PCDN"},
	"cn_net":         {Group: "other", Name: "国内网络", NameEN: "China networks"},
	"unknown":        {Group: "unknown", Name: "未识别", NameEN: "Unknown"},
}

var builtinASNKinds = map[string][]string{
	"idc": {
		"IDC", "CLOUD", "CLOUDS", "DATACENTER", "DC", "HOSTING", "SERVER", "ALIBABA", "ALIYUN",
		"TENCENT", "HUAWEI", "AMAZON", "BAIDU", "BYTEDANCE", "KSYUN", "KINGSOFT", "UCLOUD",
		"QINIU", "JDCOM", "VOLCANO", "NETEASE", "QIHOO", "CDNETWORKS", "WANGSU", "CHINACACHE",
		"GOOGLE", "MICROSOFT", "CLOUDFLARE", "AKAMAI", "FASTLY",
	},
	"broadband": {
		"MAN", "BACKBONE", "CMNET", "CHINA169", "CHINANET", "CNCGROUP", "CHINAMOBILE",
		"CHINAUNICOM", "CHINATELECOM", "UNICOM", "TELECOM", "MOBILE", "BROADBAND", "CTTNET",
		"CERNET", "CMI", "GWBN", "DRPENG",
	},
}
