# sam-mx: the inbound SMTP receiver for agent email (compose profile `mail-in`). Both images are
# pinned by digest; Go modules are pinned by go.sum.
# Go 1.26.12-alpine3.24. Use the digest as the single authoritative image reference.
FROM golang@sha256:f473c015711368d851c672cbbffac9492ca04923772cac4ca142e41a1c18f183 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/sam-mx .

# Alpine 3.25.0. The digest pins the exact runtime image.
FROM alpine@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
# Pinned: setcap is only used at build time, to let the unprivileged process bind port 25.
RUN apk add --no-cache libcap-utils=2.78-r1
COPY --from=build /out/sam-mx /usr/local/bin/sam-mx
# The file capability is the only privilege: compose runs it as an unprivileged uid with every
# other capability dropped (docker-compose.yml, service sam-mx).
RUN setcap cap_net_bind_service=+ep /usr/local/bin/sam-mx && apk del libcap-utils
# Never root, even without compose's `user:` (which sets the same uid on the box).
USER 7102:7102
ENTRYPOINT ["/usr/local/bin/sam-mx"]
