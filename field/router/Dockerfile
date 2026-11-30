# A home router for the field tests: NAT from a home network to the "internet" network, and - when UPNP=1 - a real
# UPnP/NAT-PMP daemon (miniupnpd) a computer at home can ask to forward a port.
FROM debian:bookworm-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends iptables iproute2 miniupnpd-iptables \
 && rm -rf /var/lib/apt/lists/*
COPY router.sh /router.sh
RUN sed -i 's/\r$//' /router.sh && chmod +x /router.sh
CMD ["/router.sh"]
