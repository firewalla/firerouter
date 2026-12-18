NETWORK_SETUP=yes
NEED_ETH_REMAP=true
NEED_FIRESTATUS=true
BLUETOOTH_TIMEOUT=3600

function get_pppoe_rps_cpus {
  echo "e"
}

function run_horse_light {
  flash_interval=${1:-2}
  pause_interval=${2:-1}
  sudo pkill -9 -x ethtool
  for ((i=3;i>=0;i--))
  do
    sudo pkill -9 -x ethtool
    sudo timeout $flash_interval ethtool -p eth${i}
    sleep $pause_interval
  done
}

function get_wpa_cli_path {
  if [[ $(lsb_release -cs) == "focal" ]]; then
    echo "${FW_PLATFORM_CUR_DIR}/bin/u20/wpa_cli"
  elif [[ $(lsb_release -cs) == "jammy" ]]; then
    echo "wpa_cli" # system native
  else
    echo "${FW_PLATFORM_CUR_DIR}/bin/wpa_cli"
  fi
}

function map_target_branch {
  case "$1" in
  "release_6_0")
    echo "release_12_0"
    ;;
  "beta_6_0")
    echo "beta_18_0"
    ;;
  "beta_7_0")
    echo "beta_19_0"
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

function get_dnsmasq_path {
  test -e /home/pi/.firewalla/run/dnsmasq && echo /home/pi/.firewalla/run/dnsmasq && return

  if [[ $(lsb_release -cs) == "jammy" ]]; then
    echo "${FW_PLATFORM_CUR_DIR}/bin/u22/dnsmasq"
  else
    echo "${FW_PLATFORM_CUR_DIR}/bin/dnsmasq"
  fi
}

function get_hostapd_path {
  if [[ $(lsb_release -cs) == "jammy" ]]; then
    echo "hostapd" # system native
  else
    echo "${FW_PLATFORM_CUR_DIR}/bin/hostapd"
  fi
}

function get_wpa_supplicant_path {
  if [[ $(lsb_release -cs) == "jammy" ]]; then
    echo "wpa_supplicant" # system native
  else
    echo "${FW_PLATFORM_CUR_DIR}/bin/wpa_supplicant"
  fi
}

function get_smcrouted_path {
  code_name=$(lsb_release -cs)
  case "$code_name" in
  "jammy")
    echo "${FW_PLATFORM_CUR_DIR}/bin/u22/smcrouted"
    ;;
  "focal")
    echo "${FW_PLATFORM_CUR_DIR}/bin/u20/smcrouted"
    ;;
  *)
    echo "${FW_PLATFORM_CUR_DIR}/bin/smcrouted"
    ;;
  esac
}

function get_default_eth_layout {
  local p=/sys/devices/pci0000:00/0000:00
  case "$(cat /sys/class/dmi/id/bios_version 2>/dev/null)" in
    FWGOLDD*)
      printf '%s\n' "eth0 $p:1d.0/0000:03:00.0 2" "eth1 $p:1c.0/0000:01:00.0 0" "eth2 $p:1c.6/0000:02:00.0 1" "eth3 $p:1d.2/0000:04:00.0 3"
      ;;
  esac
}
