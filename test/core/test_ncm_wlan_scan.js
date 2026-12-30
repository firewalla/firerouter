/*    Copyright 2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or modify
 *    it under the terms of the GNU Affero General Public License, version 3,
 *    as published by the Free Software Foundation.
 *
 *    This program is distributed in the hope that it will be useful,
 *    but WITHOUT ANY WARRANTY; without even the implied warranty of
 *    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *    GNU Affero General Public License for more details.
 *
 *    You should have received a copy of the GNU Affero General Public License
 *    along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

'use strict'

const path = require('path');
// plugin_loader reads config/config.json from here, so this also runs off-device
process.env.FIREROUTER_HOME = process.env.FIREROUTER_HOME || path.resolve(__dirname, '../..');

const expect = require('chai').expect;

const ALL_BSS = [
  "bssid / frequency / signal level / flags / ssid",
  "20:6d:31:61:00:0f\t5280\t-33\t[WPA2-PSK-CCMP][ESS]\tTerryGold",
  "aa:bb:cc:dd:ee:01\t2437\t-60\t[ESS]\tCafe",
  "20:6d:31:80:00:70\t5240\t-20\t[WPA2-PSK-CCMP][ESS]\tOwnAP",
  ""
].join("\n");

describe('Test WLAN scan while the Wi-Fi client searches for its network', function() {
  const saved = {};
  let wpaState, wpaCalls, apScanPrepared;
  let pl, platform, WLANInterfacePlugin, ncm;

  before(() => {
    // other suites swap cached modules, so take the ones network_config_mgr resolves at call time now and load a private
    // copy of it on top of them, leaving the shared cached copy alone
    pl = require('../../plugins/plugin_loader.js');
    platform = require('../../platform/PlatformLoader.js').getPlatform();
    WLANInterfacePlugin = require('../../plugins/interface/wlan_intf_plugin.js');
    const ncmPath = require.resolve('../../core/network_config_mgr.js');
    const cached = require.cache[ncmPath];
    delete require.cache[ncmPath];
    try {
      ncm = require(ncmPath);
    } finally {
      if (cached)
        require.cache[ncmPath] = cached;
      else
        delete require.cache[ncmPath];
    }
    saved.getPluginInstance = pl.getPluginInstance;
    saved.execWpaCli = WLANInterfacePlugin.execWpaCli;
    saved.prepareAPScanInterface = WLANInterfacePlugin.prepareAPScanInterface;
    saved.getWifiClientInterface = platform.getWifiClientInterface;
    saved.getAPScanInterface = platform.getAPScanInterface;
    saved.getExclusiveWLANSibling = platform.getExclusiveWLANSibling;
    saved.getWpaCliScanResultCommand = platform.getWpaCliScanResultCommand;
    saved.getSelfWlanMacs = ncm._getSelfWlanMacs;
  });

  beforeEach(() => {
    wpaState = "SCANNING";
    wpaCalls = [];
    apScanPrepared = false;
    ncm.lastWlanScan = null;
    // isInterfacePresent for platforms where the client is the AP scan interface too, it ends the scan there
    const staPlugin = { getWpaStatus: async () => ({ wpa_state: wpaState }), isInterfacePresent: async () => false };
    // the AP scan interface is missing, so a fallback to it returns [] before touching the radio
    pl.getPluginInstance = (category, name) => category === "interface" && name === "wlan0" ? staPlugin : null;
    WLANInterfacePlugin.execWpaCli = async (ifname, ctrlDir, args) => { wpaCalls.push([ifname, ...args]); return { stdout: ALL_BSS }; };
    WLANInterfacePlugin.prepareAPScanInterface = async () => { apScanPrepared = true; return false; };
    platform.getWifiClientInterface = () => "wlan0";
    platform.getAPScanInterface = () => "wlan_ap_scan";
    platform.getExclusiveWLANSibling = () => null;
    platform.getWpaCliScanResultCommand = () => "all_bss";
    ncm._getSelfWlanMacs = async () => ["20:6D:31:80:00:70"];
  });

  after(() => {
    pl.getPluginInstance = saved.getPluginInstance;
    WLANInterfacePlugin.execWpaCli = saved.execWpaCli;
    WLANInterfacePlugin.prepareAPScanInterface = saved.prepareAPScanInterface;
    platform.getWifiClientInterface = saved.getWifiClientInterface;
    platform.getAPScanInterface = saved.getAPScanInterface;
    platform.getExclusiveWLANSibling = saved.getExclusiveWLANSibling;
    platform.getWpaCliScanResultCommand = saved.getWpaCliScanResultCommand;
    ncm._getSelfWlanMacs = saved.getSelfWlanMacs;
    ncm.lastWlanScan = null;
  });

  it('should return the results of the searching client without a scan of its own', async () => {
    const wlans = await ncm.getWlansViaWpaSupplicant();
    expect(wpaCalls).to.eql([["wlan0", "all_bss"]]);
    expect(apScanPrepared).to.equal(false);
    expect(wlans.map(w => w.ssid)).to.eql(["TerryGold", "Cafe"]);
    expect(wlans[0]).to.include({ mac: "20:6D:31:61:00:0F", freq: 5280, signal: -33 });
    expect(wlans[0].flags).to.eql(["WPA2-PSK-CCMP", "ESS"]);
    expect(ncm.getRecentWlanScan()).to.eql(wlans);
  });

  it('should scan on the AP scan interface while the client is not searching', async () => {
    for (const state of ["COMPLETED", "DISCONNECTED", "INACTIVE"]) {
      wpaState = state;
      wpaCalls = [];
      const wlans = await ncm.getWlansViaWpaSupplicant();
      expect(wpaCalls, state).to.eql([]);
      expect(wlans, state).to.eql([]);
    }
  });

  it('should scan on the AP scan interface when the client has no results yet', async () => {
    WLANInterfacePlugin.execWpaCli = async (ifname, ctrlDir, args) => { wpaCalls.push([ifname, ...args]); return { stdout: ALL_BSS.split("\n")[0] + "\n" }; };
    const wlans = await ncm.getWlansViaWpaSupplicant();
    expect(wpaCalls).to.eql([["wlan0", "all_bss"]]);
    expect(wlans).to.eql([]);
    expect(ncm.getRecentWlanScan()).to.equal(null);
  });

  it('should scan on the AP scan interface when reading the client fails', async () => {
    WLANInterfacePlugin.execWpaCli = async () => { throw new Error("wpa_supplicant is not running"); };
    const wlans = await ncm.getWlansViaWpaSupplicant();
    expect(wlans).to.eql([]);
  });

  it('should leave platforms whose AP scan interface is the client itself alone', async () => {
    platform.getAPScanInterface = () => "wlan0";
    await ncm.getWlansViaWpaSupplicant();
    expect(wpaCalls).to.eql([]);
  });

  it('should not read the client when the caller waits for a scan', async () => {
    await ncm.getWlansViaWpaSupplicant(true);
    expect(wpaCalls).to.eql([]);
  });
});
