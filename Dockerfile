FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY index.html styles.css app.js account.js server.js store.js services.js security.js manage-admin.js ./
USER node
ENV NODE_ENV=production BIND_HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
