FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node . .
USER node
EXPOSE 3000
CMD ["node", "server.js"]
