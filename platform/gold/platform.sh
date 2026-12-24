NETWORK_SETUP=yes
NEED_ETH_REMAP=true
BLUETOOTH_TIMEOUT=3600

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
    echo "release_6_0"
    ;;
  "beta_6_0")
    echo "beta_6_0"
    ;;
  "beta_7_0")
    echo "beta_7_0"
    ;;
  # legacy alpha branch: follow beta_7_0, which carries the signed release tags
  "beta_8_0")
    echo "beta_7_0"
    ;;
  "master")
    echo "master"
    ;;
  *)
    echo $1
    ;;
  esac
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

# measured on one box of each model; Gold v1 and v2 report the same product name, so the BIOS tells them apart
function get_default_eth_layout {
  local p=/sys/devices/pci0000:00/0000:00
  case "$(cat /sys/class/dmi/id/bios_version 2>/dev/null)" in
    FWGOLDA*)
      printf '%s\n' "eth0 $p:1c.0/0000:01:00.0 0" "eth1 $p:1c.1/0000:02:00.0 1" "eth2 $p:1c.2/0000:03:00.0 2" "eth3 $p:1c.3/0000:04:00.0 3"
      ;;
    FWGOLDB*)
      printf '%s\n' "eth0 $p:13.0/0000:01:00.0 0" "eth1 $p:13.1/0000:02:00.0 1" "eth2 $p:13.2/0000:03:00.0 2" "eth3 $p:13.3/0000:04:00.0 3"
      ;;
    FWGOLDC*)
      # Gold Plus: same slots as Gold v2, MACs counting down
      printf '%s\n' "eth0 $p:13.0/0000:01:00.0 3" "eth1 $p:13.1/0000:02:00.0 2" "eth2 $p:13.2/0000:03:00.0 1" "eth3 $p:13.3/0000:04:00.0 0"
      ;;
  esac
}
