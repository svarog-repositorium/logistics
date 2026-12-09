FROM node:22-alpine
WORKDIR /app
COPY package.json server.js backup.js ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
ENV DATA_DIR=/data PORT=3000 NODE_OPTIONS=--disable-warning=ExperimentalWarning
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://localhost:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
