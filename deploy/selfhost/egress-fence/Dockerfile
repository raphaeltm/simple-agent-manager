# The celld egress fence: applies the nftables table rendered by `pnpm selfhost:deploy`
# (.state/egress-fence.nft), then latches unhealthy if it goes missing or changes.
FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
# Pinned: the fence is a security control; a package update must be a reviewed change.
RUN apk add --no-cache nftables=1.1.7-r1
COPY fence.sh /usr/local/bin/sam-egress-fence
ENTRYPOINT ["/bin/sh", "/usr/local/bin/sam-egress-fence"]
CMD ["run"]
