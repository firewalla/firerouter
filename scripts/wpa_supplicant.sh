#!/bin/bash

INTF=$1

source /home/pi/firerouter/platform/platform.sh

WPA_SUPPLICANT_BINARY=$(get_wpa_supplicant_path)
WPA_CLI_BINARY=$(get_wpa_cli_path)
WPA_ACTION_SCRIPT=$(get_wpa_action_script_path)

$WPA_SUPPLICANT_BINARY -B -s -i $INTF -c /home/pi/.router/config/wpa_supplicant/$INTF.conf -P /home/pi/.router/run/wpa_supplicant/$INTF.pid
# a wpa_cli whose PING went out as wpa_supplicant terminated waits up to 10s for the reply and ignores SIGTERM meanwhile,
# which holds up stopping the service, so it is killed on stop. It runs in the background for the trap to run at once
CLI_PID=""
trap '[[ -n "$CLI_PID" ]] && kill -9 $CLI_PID 2>/dev/null; exit 0' TERM INT
# use infinite loop to start wpa_cli in case it is down due to failed to PING wpa_supplicant
while true; do
  $WPA_CLI_BINARY -p /home/pi/.router/run/wpa_supplicant/$INTF/ -i $INTF -a $WPA_ACTION_SCRIPT &
  CLI_PID=$!
  wait $CLI_PID
  sleep 1
done
