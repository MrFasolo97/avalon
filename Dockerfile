FROM node:24

# R6/R11: bake the exact source commit into the image. Runtime /version and
# NODE_STATUS read GIT_COMMIT (src/commitHash.js) so releases remain identifiable.
# Sources come from THIS build context (no git clone): build with
#   docker build --build-arg "GIT_COMMIT=$(git rev-parse --short HEAD)" .
# (see docker/scripts/run_avalon_docker_container.sh). Without the arg the image
# honestly reports "unknown" instead of labelling a different checkout.
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=${GIT_COMMIT}

LABEL "project.home"="https://github.com/MrFasolo97/avalon"

WORKDIR /avalon

# Layer caching: install dependencies before copying the rest of the sources.
COPY package*.json ./
RUN npm ci

COPY . .

RUN mkdir -p /avalon/genesis /avalon/dump && chown -R node:node /avalon

EXPOSE 6001
EXPOSE 3001

ENV DB_URL=mongodb://localhost:27017
ENV DB_NAME=avalon
ENV NODE_OWNER="default user"
ENV NODE_OWNER_PUB="Invalid Key"
ENV NODE_OWNER_PRIV="Invalid Key"
# Default seed peer for the new_net chain (doc/new-net.md). The old
# api.avalon.wtf / avalon.nannal.com / 82.66.109.22 hosts serve the legacy
# mainnet chain: a node pointed at them answers "Different chain id" and drops
# the connection, so an image built from this branch could never bootstrap.
# Override PEERS at run time to add or replace seeds.
ENV PEERS=ws://dtube.fso.ovh:6003

USER node

CMD ["npm", "start"]
