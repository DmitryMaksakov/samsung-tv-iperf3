# Build stage exists purely so bufferutil's native addon can compile. RFC 6455
# obliges clients to mask every payload byte, so the relay unmasks every byte of
# the test stream; the addon keeps that off the JS hot path.
FROM node:20-alpine AS build
WORKDIR /build
RUN apk add --no-cache python3 make g++
COPY package.json ./
RUN npm install --omit=dev

FROM node:20-alpine
RUN apk add --no-cache iperf3
WORKDIR /app
COPY --from=build /build/node_modules ./node_modules
COPY relay.js entrypoint.sh ./
RUN chmod +x entrypoint.sh

ENV RELAY_PORT=5202 \
    IPERF_HOST=127.0.0.1 \
    IPERF_PORT=5201

# 5202: WebSocket relay, what the TV connects to.
# 5201: the bundled iperf3, exposed so a native client can calibrate the relay.
EXPOSE 5202 5201

ENTRYPOINT ["/app/entrypoint.sh"]
