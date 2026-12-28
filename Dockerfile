# Stage 1: compile the ESP32 firmware
FROM debian:bookworm-slim AS firmware
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl python3
RUN curl -fsSL https://github.com/arduino/arduino-cli/releases/download/v1.3.1/arduino-cli_1.3.1_Linux_64bit.tar.gz | tar xz -C /usr/local/bin arduino-cli
ENV ESP_INDEX=https://raw.githubusercontent.com/espressif/arduino-esp32/gh-pages/package_esp32_index.json
RUN arduino-cli config init \
 && arduino-cli config set network.connection_timeout 900s \
 && arduino-cli core update-index --additional-urls $ESP_INDEX \
 && arduino-cli core install esp32:esp32@3.3.13 --additional-urls $ESP_INDEX \
 && arduino-cli lib install "SparkFun MAX3010x Pulse and Proximity Sensor Library@1.1.2"
WORKDIR /src
COPY scripts ./scripts
COPY esp32 ./esp32
RUN sh scripts/build-firmware.sh

# Stage 2: the website
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
COPY package.json ./
COPY src ./src
COPY public ./public
COPY --from=firmware /src/public/firmware ./public/firmware
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
