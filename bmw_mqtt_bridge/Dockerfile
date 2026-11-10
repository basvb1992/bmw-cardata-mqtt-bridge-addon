FROM node:20-alpine

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

COPY bridge.js server.js auth-utils.js telemetry-utils.js ./
COPY www ./www

CMD ["node", "bridge.js"]
