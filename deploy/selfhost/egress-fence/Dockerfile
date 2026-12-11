# The celld egress fence: applies the nftables table rendered by `pnpm selfhost:deploy`
# (.state/egress-fence.nft), then latches unhealthy if it goes missing or changes.
FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
# Pinned: the fence is a security control; a package update must be a reviewed change.
RUN apk add --no-cache nftables=1.1.7-r1
COPY fence.sh /usr/local/bin/sam-egress-fence
ENTRYPOINT ["/bin/sh", "/usr/local/bin/sam-egress-fence"]
CMD ["run"]
