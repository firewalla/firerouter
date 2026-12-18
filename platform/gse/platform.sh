NETWORK_SETUP=yes
NEED_ETH_REMAP=true
NEED_FIRESTATUS=true

function get_pppoe_rps_cpus {
  echo "7"
}

function map_target_branch {
  case "$1" in
  "release_6_0")
    echo "release_11_0"
    ;;
  "beta_6_0")
    echo "beta_16_0"
    ;;
  "beta_7_0")
    echo "beta_17_0"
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

function get_default_eth_layout {
  local p=/sys/devices/platform
  printf '%s\n' "eth0 $p/3c0800000.pcie/pci0002:20/0002:20:00.0/0002:21:00.0 0" "eth1 $p/fe2a0000.ethernet 1" \
    "eth2 $p/fe010000.ethernet 2" "eth3 $p/3c0400000.pcie/pci0001:10/0001:10:00.0/0001:11:00.0 3"
}
