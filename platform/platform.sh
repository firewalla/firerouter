#!/bin/bash

FW_PLATFORM_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null && pwd )"

UNAME=$(uname -m)
NETWORK_SETUP=yes
BLUETOOTH_TIMEOUT=3600
NEED_FIRERESET=true
# record ethN MAC/PCI path and, when a port fails to probe at boot, rename/dummy it back in place
NEED_ETH_REMAP=false
ETH_PORT_COUNT=4
# a box reset flushes redis but keeps /data, so the mapping must survive there for a box with a dead port
ETH_INFO_FILE=/data/ethInfo.json

function run_horse_light {
  return
}

function get_pppoe_rps_cpus {
  echo "f"
}

function map_target_branch {
  echo $1
}

function led_report_network_down {
  return
}

function led_report_network_up {
  return
}

function get_node_modules_dir {
  echo "${FW_PLATFORM_CUR_DIR}/node_modules"
}

function get_dnsmasq_path {
  test -e /home/pi/.firewalla/run/dnsmasq && echo /home/pi/.firewalla/run/dnsmasq && return

  echo "${FW_PLATFORM_CUR_DIR}/bin/dnsmasq"
}

function get_dhcpcd_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/dhcpcd"
}

function get_ndppd_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/ndppd"
}

function get_mcproxy_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/mcproxy"
}

function get_firereset_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/firereset"
}

function get_hostapd_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/hostapd"
}

function get_hostapd_options {
  echo ""
}

function get_wpa_action_script_path {
  echo "/home/pi/firerouter/scripts/wpa_action.sh"
}

function get_hostapd_cli_path {
  echo ""
}

function get_wpa_supplicant_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/wpa_supplicant"
}

function get_wpa_cli_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/wpa_cli"
}

function get_smcrouted_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/smcrouted"
}

function get_mstpd_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/mstpd"
}

function get_mstpctl_path {
  echo "${FW_PLATFORM_CUR_DIR}/bin/mstpctl"
}

function get_pci_path {
  eth=$1
  path=$(readlink -f /sys/class/net/$eth)
  pci_path=${path%"/net/$eth"}
  echo "${pci_path}$(get_eth_dev_suffix $eth)"
}

# lets a platform tell apart ports that share one device
function get_eth_dev_suffix {
  return
}

# the factory MAC, as a bond or a MAC clone in the network config changes the current one
function get_perm_mac {
  local mac=$(sudo ethtool -P $1 2>/dev/null | awk '{print tolower($NF)}')
  if [[ $mac =~ ^([0-9a-f]{2}:){5}[0-9a-f]{2}$ && $mac != "00:00:00:00:00:00" ]]; then
    echo $mac
  fi
}

function record_eth_interfaces {
  [[ $NEED_ETH_REMAP == "true" ]] || return 0
  local last=$((ETH_PORT_COUNT - 1))
  # only record when every port is detected; a dummy stand-in links to /sys/devices/virtual
  if [[ $(readlink -e $(seq -f "/sys/class/net/eth%g" 0 $last) | grep -v virtual | wc -l) == "$ETH_PORT_COUNT" ]]; then
    local all=""
    for (( i = 0; i <= last; i++ )); do
      pci_path=$(get_pci_path eth${i})
      mac=$(get_perm_mac eth${i})
      [[ -n "$mac" ]] || mac=$(cat /sys/class/net/eth${i}/address)
      info="{\"mac\":\"$mac\",\"pci_path\":\"$pci_path\"}"
      redis-cli -n 1 hset ethInfo eth${i} "$info"
      all="${all:+$all,}\"eth${i}\":$info"
    done
    save_eth_info_file "{$all}"
  elif [[ ! -s $ETH_INFO_FILE ]]; then
    # a box that upgraded with a port already dead has its mapping only in redis, which a reset flushes
    local saved=$(redis-cli -n 1 --raw hgetall ethInfo | jq -Rnc '[inputs] | [range(0; length; 2) as $i | {key: .[$i], value: (.[$i + 1] | fromjson)}] | from_entries' 2>/dev/null)
    if [[ $(jq length <<< "$saved" 2>/dev/null) == "$ETH_PORT_COUNT" ]]; then
      save_eth_info_file "$saved"
    fi
  fi
}

# rewrite only on change, and atomically, so neither flash wear nor a power cut costs the copy
function save_eth_info_file {
  if [[ "$(cat $ETH_INFO_FILE 2>/dev/null)" != "$1" ]]; then
    echo "$1" | sudo tee $ETH_INFO_FILE.tmp >/dev/null && sudo mv $ETH_INFO_FILE.tmp $ETH_INFO_FILE
  fi
}

# the saved info of one port, from /data first, then from redis, where boxes recorded before kept it
function get_saved_eth_info {
  local info=$(jq -c --arg eth "$1" '.[$eth] // empty' $ETH_INFO_FILE 2>/dev/null)
  if [[ -z "$info" ]]; then
    info=$(redis-cli -n 1 hget ethInfo $1)
  fi
  echo "$info"
}

# the model's port layout, one "ethN <path> <mac offset>" line per port, for a box with no saved mapping, e.g. after a reflash
function get_default_eth_layout {
  return
}

# the mapping derived from the layout and the ports that did come up, as the saved ethInfo json; a port's MAC is
# left out unless at least two live ports agree on the base the offsets count from
function get_layout_eth_info {
  local layout=$(get_default_eth_layout)
  [[ -n "$layout" ]] || return 0
  local -A offset_of
  local name path offset perm base="" oui="" usable=0 bases=""
  while read -r name path offset; do
    offset_of[$path]=$offset
  done <<< "$layout"
  for dev in /sys/class/net/eth*; do
    name=${dev##*/}
    [[ $name =~ ^eth[0-9]+$ && $(readlink -e $dev) != */virtual/* ]] || continue
    path=$(get_pci_path $name)
    offset=${offset_of[$path]}
    # a port the layout doesn't know means the layout doesn't fit this box
    [[ -n "$offset" ]] || return 0
    perm=$(get_perm_mac $name)
    [[ -n "$perm" ]] || continue
    perm=$((16#${perm//:/}))
    bases="$bases ${path##*/devices/}=$(printf '%012x' $((perm - offset)))"
    if [[ -z "$base" ]]; then
      base=$((perm - offset))
      oui=$((perm >> 24))
    elif [[ $((perm - offset)) != "$base" ]]; then
      base="mismatch"
    fi
    usable=$((usable + 1))
  done
  if [[ $usable -lt 2 || $base == "mismatch" ]]; then
    # otherwise a missing port without a dummy leaves no trace of why
    logger "eth layout: no MAC for missing ports, $usable usable live ports, bases:${bases:- none}"
    base=""
  fi
  local all="" mac
  while read -r name path offset; do
    mac=""
    if [[ -n "$base" && $(((base + offset) >> 24)) == "$oui" ]]; then
      mac=$(printf '%012x' $((base + offset)) | sed 's/../&:/g; s/:$//')
    fi
    all="${all:+$all,}\"$name\":{${mac:+\"mac\":\"$mac\",}\"pci_path\":\"$path\"}"
  done <<< "$layout"
  echo "{$all}"
}

function count_saved_eth_mac {
  local n=0
  for (( k = 0; k < ETH_PORT_COUNT; k++ )); do
    if [[ $(get_saved_eth_info eth${k} | jq -r '.mac // empty' 2>/dev/null) == "$1" ]]; then
      n=$((n + 1))
    fi
  done
  echo $n
}

function remap_eth_interfaces {
  [[ $NEED_ETH_REMAP == "true" ]] || return 0
  local last=$((ETH_PORT_COUNT - 1))
  local missing=""
  for (( i = 0; i <= last; i++ )); do
    [[ -e /sys/class/net/eth${i} ]] || missing="1"
  done
  if [[ -z "$missing" ]]; then
    return
  fi
  # computed before any rename below moves a port
  local layout_info=$(get_layout_eth_info)
  local saved="1"
  if [[ ! -s $ETH_INFO_FILE && $(redis-cli -n 1 type ethInfo) == "none" ]]; then
    saved=""
    if [[ -z "$layout_info" ]]; then
      return
    fi
  fi
  dummy_module_loaded=""
  for (( i = last; i >= 0; i-- )); do
    if [[ ! -e /sys/class/net/eth${i} ]]; then
      if [[ -n "$saved" ]]; then
        info=$(get_saved_eth_info eth${i})
      else
        info=$(jq -c --arg eth "eth${i}" '.[$eth] // empty' <<< "$layout_info")
      fi
      # "|" rather than a space, as read would fold an empty MAC into the path
      IFS='|' read -r mac pci_path <<< "$(jq -r '"\(.mac // "")|\(.pci_path // "")"' <<< "$info" 2>/dev/null)"
      if [[ -z "$pci_path" ]]; then
        return
      fi
      # older releases saved the current MAC, which bond members share; the layout's factory MAC is
      # used instead where it can be derived
      if [[ -n "$saved" && -n "$mac" && $(count_saved_eth_mac $mac) -gt 1 ]]; then
        layout_mac=$(jq -r --arg eth "eth${i}" '.[$eth].mac // empty' <<< "$layout_info" 2>/dev/null)
        mac=${layout_mac:-$mac}
      fi
      for (( j = i - 1; j >= 0; j-- )); do
        pci_path2=$(get_pci_path eth${j})
        if [[ -n "$pci_path2" && $pci_path == $pci_path2 ]]; then
          # a latter eth interface may substitute for a previous eth's name, need to restore its original name from the saved eth info
          sudo ip link set eth${j} down
          sudo ip link set eth${j} name eth${i}
          sudo ip link set eth${i} up
          break;
        fi
      done;
      # without a MAC a dummy would give the box a made-up identity, so the port is left missing
      if [[ ! -e /sys/class/net/eth${i} && -n "$mac" ]]; then
        # create a dummy interface
        if [[ -z "$dummy_module_loaded" ]]; then
          sudo modprobe dummy
          dummy_module_loaded="1"
        fi
        sudo ip link add eth${i} type dummy
        sudo ip link set eth${i} address ${mac}
        sudo ip link set eth${i} up
      fi
    fi
  done;
}

function before_firereset {
  return
}

case "$UNAME" in
  "x86_64")
    if [[ -e /etc/firewalla-release ]]; then
      BOARD=$( . /etc/firewalla-release 2>/dev/null && echo $BOARD || cat /etc/firewalla-release )
    else
      BOARD='unknown'
    fi
    case $BOARD in
      gold-pro)
        source $FW_PLATFORM_DIR/goldpro/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/goldpro
        ;;
      crystal)
        source $FW_PLATFORM_DIR/crystal/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/crystal
        ;;
      *)
        source $FW_PLATFORM_DIR/gold/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/gold
        ;;
    esac
    ;;
  "aarch64")
    if [[ -e /etc/firewalla-release ]]; then
      BOARD=$( . /etc/firewalla-release 2>/dev/null && echo $BOARD || cat /etc/firewalla-release )
    else
      BOARD='unknown'
    fi
    case $BOARD in
      navy)
        source $FW_PLATFORM_DIR/navy/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/navy
        ;;
      gold-se)
        source $FW_PLATFORM_DIR/gse/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/gse
        ;;
      purple-se)
        source $FW_PLATFORM_DIR/pse/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/pse
        ;;
      purple)
        source $FW_PLATFORM_DIR/purple/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/purple
        ;;
      orange)
        source $FW_PLATFORM_DIR/orange/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/orange
        ;;
      goldplus2)
        source $FW_PLATFORM_DIR/goldplus2/platform.sh
        FW_PLATFORM_CUR_DIR=$FW_PLATFORM_DIR/goldplus2
        ;;
      *)
        unset FW_PLATFORM_CUR_DIR
        ;;
    esac
    ;;
  *)
    ;;
esac

export DP_SO_PATH="$FW_PLATFORM_CUR_DIR/bin/libdnsproxy.so"
