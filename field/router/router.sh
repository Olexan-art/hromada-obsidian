#!/bin/sh
# HOME: the home network's interface address prefix (192.168.10), INET: the internet side (11.22.33); UPNP=1 or 0
set -e
IPT=iptables-legacy
home_if=$(ip -o -4 addr | awk -v p="$HOME_NET" '$4 ~ "^"p {print $2; exit}')
inet_if=$(ip -o -4 addr | awk -v p="$INET_NET" '$4 ~ "^"p {print $2; exit}')
inet_ip=$(ip -o -4 addr show "$inet_if" | awk '{print $4}' | cut -d/ -f1)
echo "home $home_if, internet $inet_if ($inet_ip), upnp $UPNP"
sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
$IPT -t nat -A POSTROUTING -o "$inet_if" -j MASQUERADE
$IPT -A FORWARD -i "$home_if" -o "$inet_if" -j ACCEPT
$IPT -A FORWARD -i "$inet_if" -o "$home_if" -m state --state ESTABLISHED,RELATED -j ACCEPT
if [ "$UPNP" = "1" ]; then
  # miniupnpd's own chains (nat MINIUPNPD for the forwards, filter MINIUPNPD to let them in)
  $IPT -t nat -N MINIUPNPD; $IPT -t nat -A PREROUTING -i "$inet_if" -j MINIUPNPD
  $IPT -t nat -N MINIUPNPD-POSTROUTING; $IPT -t nat -I POSTROUTING -o "$inet_if" -j MINIUPNPD-POSTROUTING
  $IPT -N MINIUPNPD; $IPT -I FORWARD -i "$inet_if" ! -o "$inet_if" -j MINIUPNPD
  cat > /etc/miniupnpd/miniupnpd.conf <<CONF
ext_ifname=$inet_if
listening_ip=$home_if
http_port=5000
enable_natpmp=yes
enable_upnp=yes
secure_mode=yes
system_uptime=yes
notify_interval=30
uuid=3c1e4a5e-0000-4000-8000-000000000001
allow 1024-65535 ${HOME_NET}.0/24 1024-65535
deny 0-65535 0.0.0.0/0 0-65535
CONF
  exec miniupnpd -d -f /etc/miniupnpd/miniupnpd.conf
fi
exec sleep infinity
