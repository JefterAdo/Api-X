FROM mcr.microsoft.com/playwright:v1.50.0-noble

WORKDIR /app

COPY package*.json ./
RUN npm install --include=dev --no-audit --no-fund

COPY . ./
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV PORT=3002
ENV DATA_DIR=/app/data

EXPOSE 3002

CMD ["npm", "start"]
