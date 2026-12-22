# Build: Go 1.24 (CGO-free) -> minimal runtime
FROM golang:1.24-alpine AS builder
ENV GOPROXY=https://goproxy.cn,direct GOSUMDB=off
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/ros-center ./cmd/ros-center

FROM alpine:3.21
# 构建现场访问 dl-cdn.alpinelinux.org 偶发 Permission denied，改用可达的镜像源
RUN sed -i 's|https://dl-cdn.alpinelinux.org|https://mirrors.aliyun.com|g' /etc/apk/repositories \
 && apk add --no-cache ca-certificates su-exec tzdata \
 && mkdir -p /app/data /app/public
COPY --from=builder /out/ros-center /app/ros-center
COPY data/catalog.json /app/catalog.json
COPY data/demo-seed.json /app/demo-seed.json
COPY data/ros-schema/capabilities.json /app/ros-schema/capabilities.json
COPY data/ros-schema/v6.json /app/ros-schema/v6.json
COPY data/ros-schema/v7.json /app/ros-schema/v7.json
COPY data/public /app/public
WORKDIR /app
ENV PORT=10086 HOST=0.0.0.0 DATA_DIR=/app/data PUBLIC_DIR=/app/public
EXPOSE 10086/tcp 2055/udp 37008/udp
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O - "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 || exit 1
CMD ["/app/ros-center"]
