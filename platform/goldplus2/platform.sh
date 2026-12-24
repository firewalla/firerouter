NETWORK_SETUP=yes
NEED_ETH_REMAP=true
ETH_PORT_COUNT=5
NEED_FIRESTATUS=true

function get_pppoe_rps_cpus {
  echo "7"
}

function map_target_branch {
  case "$1" in
  "release_6_0")
    echo "release_14_0"
    ;;
  "beta_6_0")
    echo "beta_22_0"
    ;;
  "beta_7_0")
    echo "beta_23_0"
    ;;
  "master")
    echo "master"
    ;;
  *)
    echo $1
    ;;
  esac
}

function led_report_network_down {
  curl 'http://127.0.0.1:9966/fire?name=firerouter&type=network_down'
}

function led_report_network_up {
  curl 'http://127.0.0.1:9966/resolve?name=firerouter&type=network_down'
}

function get_hostapd_path {
  echo "hostapd"
}

function get_wpa_supplicant_path {
  echo "wpa_supplicant"
}

function get_wpa_cli_path {
  echo "wpa_cli"
}

function get_ndppd_path {
  echo "ndppd"
}

function get_dhcpcd_path {
  echo "dhcpcd"
}

function get_eth_dev_suffix {
  # eth0 and eth4 share one SoC ethernet device; only their device tree mac node tells them apart
  of_node=$(readlink -e /sys/class/net/$1/of_node)
  if [[ -n "$of_node" ]]; then
    echo "/${of_node##*/}"
  fi
}

function get_default_eth_layout {
  local p=/sys/devices/platform/soc
  printf '%s\n' "eth0 $p/15100000.ethernet/mac@2 0" "eth1 $p/11290000.pcie/pci0002:00/0002:00:00.0/0002:01:00.0 1" \
    "eth2 $p/11310000.pcie/pci0001:00/0001:00:00.0/0001:01:00.0 2" "eth3 $p/11300000.pcie/pci0000:00/0000:00:00.0/0000:01:00.0 3" \
    "eth4 $p/15100000.ethernet/mac@1 4"
}
