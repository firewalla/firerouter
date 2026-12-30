/*    Copyright 2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or  modify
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

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const pl = require('../../plugins/plugin_loader.js');
const util = require('../../util/util.js');
const OrangePlatform = stub.load(require.resolve('../../platform/orange/OrangePlatform.js'));

// `iw phy <phy> channels` for the 5G part: 52-64 usable, 100-112 available, 116-128 usable, 132-140 usable, 144 absent
const IW_CHANNELS = [
  ...[36, 40, 44, 48].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Maximum TX power: 23.0 dBm`),
  ...[52, 56, 60, 64].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Radar detection\n\t\t  DFS state: usable (for 100 sec)`),
  ...[100, 104, 108, 112].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Radar detection\n\t\t  DFS state: available (for 100 sec)`),
  ...[116, 120, 124, 128, 132, 136, 140].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Radar detection\n\t\t  DFS state: usable (for 100 sec)`),
  ...[149, 153, 157, 161, 165].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Maximum TX power: 30.0 dBm`),
  `\t\t* 5845 MHz [169] (disabled)`,
].join("\n");

describe('Test Orange AP channel switch on STA authentication', function(){
  this.timeout(30000);

  const orig = {getPluginInstances: pl.getPluginInstances, delay: util.delay};
  let platform;
  let apChandef;
  let staChandef;
  let paused;

  const auth = (freq, ssid = "uplink") => platform.onEvent("EVENT_WPA_AUTHENTICATING", {pid: "[1]", bssid: "20:6d:31:00:00:01", ssid, freq});
  const band = (b) => platform.apStateAutomata.bands[b];

  beforeEach(() => {
    stub.reset();
    stub.outputFor("iw phy", IW_CHANNELS);
    platform = new OrangePlatform();
    clearInterval(platform.apStateAutomataTask);
    paused = [];
    platform.pauseAP = (b) => paused.push(b);
    platform._get80211PhyName = async () => "phy1";
    platform.getWpaCliBinPath = async () => "wpa_cli";
    platform._getPrimaryAPInterface = async (b) => b === "5g" ? "wlan5g_a" : "wlan24g_a";
    apChandef = {channel: 36, freq: 5180, width: 160, center1: 5250};
    // the AP reports the new frequency once the switch has been issued
    staChandef = null;
    platform._getChandef = async (intf) => {
      if (intf === "wlan0")
        return stub.matching("wlan0 disconnect").length > 0 ? null : staChandef;
      if (!apChandef)
        return null;
      const switched = platform._switchedTo && stub.matching("chan_switch").length > 0;
      return switched ? Object.assign({}, apChandef, {freq: platform._switchedTo}, platform._switchedWidth ? {width: platform._switchedWidth} : {}) : apChandef;
    };
    stub.outputFor("chan_switch", "OK");
    pl.getPluginInstances = (category) => category === "hostapd" ? {wlan5g_a: {networkConfig: {params: {hw_mode: "a", channel: 0}}}} : {};
    util.delay = async () => {};
  });
  afterEach(() => {
    pl.getPluginInstances = orig.getPluginInstances;
    util.delay = orig.delay;
  });

  describe('channel switch arguments', function() {
    it('should switch 2.4G at 20 MHz', async() => {
      expect(await platform._getCSAArgs("2.4g", 2412, 40)).to.eql(["2412", "ht", "he"]);
    });
    it('should narrow to 80 MHz and stay off usable DFS channels', async() => {
      expect(await platform._getCSAArgs("5g", 5200, 160)).to.eql(["5200", "sec_channel_offset=-1", "center_freq1=5210", "bandwidth=80", "ht", "vht", "he"]);
    });
    it('should use available DFS channels', async() => {
      expect(await platform._getCSAArgs("5g", 5500, 160)).to.eql(["5500", "sec_channel_offset=1", "center_freq1=5530", "bandwidth=80", "ht", "vht", "he"]);
    });
    it('should give up when the primary channel needs a CAC', async() => {
      expect(await platform._getCSAArgs("5g", 5260, 160)).to.equal(null);
      expect(await platform._getCSAArgs("5g", 5580, 80)).to.equal(null);
    });
    it('should align channels from 149 on to 5745', async() => {
      expect(await platform._getCSAArgs("5g", 5745, 80)).to.eql(["5745", "sec_channel_offset=1", "center_freq1=5775", "bandwidth=80", "ht", "vht", "he"]);
      expect(await platform._getCSAArgs("5g", 5805, 80)).to.eql(["5805", "sec_channel_offset=-1", "center_freq1=5775", "bandwidth=80", "ht", "vht", "he"]);
    });
    it('should not go wider than the AP', async() => {
      expect(await platform._getCSAArgs("5g", 5200, 40)).to.eql(["5200", "sec_channel_offset=-1", "center_freq1=5190", "bandwidth=40", "ht", "vht", "he"]);
      expect(await platform._getCSAArgs("5g", 5200, 20)).to.eql(["5200", "ht", "vht", "he"]);
    });
    it('should fall back to 20 MHz when a channel of the block is disabled', async() => {
      // 165 has no 40 MHz partner on this radio, 169 is disabled
      expect(await platform._getCSAArgs("5g", 5825, 80)).to.eql(["5825", "ht", "vht", "he"]);
    });
  });

  describe('authentication on another channel', function() {
    it('should switch the AP instead of stopping it', async() => {
      platform._switchedTo = 5200;
      await auth(5200);
      expect(stub.matching("chan_switch")).to.eql(["sudo hostapd_cli -p " + require('../../util/firerouter.js').getRuntimeFolder() + "/hostapd -i wlan5g_a chan_switch 5 5200 sec_channel_offset=-1 center_freq1=5210 bandwidth=80 ht vht he"]);
      expect(stub.matching("bssid_ignore clear").length).to.equal(1);
      // the STA is held off around the switch so it cannot join another uplink meanwhile
      const wpa = stub.calls.filter(c => / (disconnect|chan_switch|reconnect)/.test(c)).map(c => c.split(" ").find(w => ["disconnect", "chan_switch", "reconnect"].includes(w)));
      expect(wpa).to.eql(["disconnect", "chan_switch", "reconnect"]);
      // scans block the switch, both the STA and the scan interface are asked to stop
      expect(stub.matching("abort_scan").map(c => c.split(" -i ")[1])).to.eql(["wlan0 abort_scan", "wlan_ap_scan abort_scan"]);
      expect(paused).to.eql([]);
      expect(band("5g").state).to.equal("STATE_NORMAL");
    });
    it('should do nothing when the AP already runs on the channel', async() => {
      apChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      await auth(5200);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(paused).to.eql([]);
    });
    it('should stop the AP when the primary channel needs a CAC', async() => {
      await auth(5260);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(paused).to.eql(["5g"]);
      expect(band("5g").state).to.equal("STATE_AP_SILENCE");
    });
    it('should stop the AP when the switch keeps being rejected', async() => {
      stub.outputFor("chan_switch", "FAIL");
      await auth(5200);
      expect(stub.matching("chan_switch").length).to.equal(10);
      expect(paused).to.eql(["5g"]);
      expect(band("5g").state).to.equal("STATE_AP_SILENCE");
    });
    it('should stop the AP when the switch does not complete', async() => {
      platform._switchedTo = null;
      await auth(5200);
      expect(stub.matching("bssid_ignore")).to.eql([]);
      expect(paused).to.eql(["5g"]);
    });
    it('should ignore a stale attempt when the STA already joined the AP channel', async() => {
      // another uplink on the AP's channel was joined while this attempt waited in the queue
      apChandef = {channel: 36, freq: 5180, width: 80, center1: 5210};
      staChandef = {channel: 36, freq: 5180, width: 80, center1: 5210};
      await auth(5200);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(paused).to.eql([]);
      expect(band("5g").state).to.equal("STATE_NORMAL");
    });
    it('should not hold off a STA that is already associated', async() => {
      apChandef = {channel: 36, freq: 5180, width: 80, center1: 5210};
      staChandef = {channel: 36, freq: 5180, width: 80, center1: 5210};
      await auth(5200);
      expect(stub.matching(" disconnect")).to.eql([]);
      expect(stub.matching(" reconnect")).to.eql([]);
    });
    it('should stop the AP when the STA is on another channel of the band than the AP', async() => {
      staChandef = {channel: 44, freq: 5220, width: 80, center1: 5210};
      await auth(5200);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(paused).to.eql(["5g"]);
    });
    it('should switch when the STA is associated on the other band', async() => {
      platform._switchedTo = 5200;
      staChandef = {channel: 6, freq: 2437, width: 20, center1: 2437};
      await auth(5200);
      expect(stub.matching("chan_switch").length).to.equal(1);
      expect(paused).to.eql([]);
    });
    it('should keep the configured channel check when the AP is not running', async() => {
      apChandef = null;
      await auth(5200);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(paused).to.eql(["5g"]);
    });
  });

  describe('channel switch ahead of an uplink', function() {
    const SCAN = "bssid / frequency / signal level / flags / ssid\n" + [
      "20:6d:31:61:00:0e\t2432\t-30\t[WPA2-PSK-CCMP][ESS]\tTerryGold",
      "20:6d:31:61:00:0f\t5200\t-50\t[WPA2-PSK-CCMP][ESS]\tTerryGold",
      "20:6d:31:ef:b3:70\t2412\t-40\t[WPA2-PSK-CCMP][ESS]\tterry\\x20Purple",
    ].join("\n");
    const ncm = require('../../core/network_config_mgr.js');
    beforeEach(() => {
      stub.outputFor("scan_results", SCAN);
      platform._switchedTo = 5200;
      ncm.lastWlanScan = null;
    });
    afterEach(() => {
      ncm.lastWlanScan = null;
    });

    it('should move the 5G AP to the uplink before the STA tries it, even when 2.4G is stronger', async() => {
      await platform.prepareSelectWifi("wlan0", "TerryGold");
      expect(stub.matching("chan_switch")).to.have.lengthOf(1);
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5200 ");
      expect(paused).to.eql([]);
    });
    it('should not move the AP again for an attempt on another BSS of the uplink it was moved for', async() => {
      platform.apStateAutomata.wpaSupplicantPID = "[1]";
      await platform.prepareSelectWifi("wlan0", "TerryGold");
      expect(platform._movedFromChandef["5g"].freq).to.equal(5180);
      await auth(5240, "TerryGold");
      expect(stub.matching("chan_switch")).to.have.lengthOf(1);
    });
    it('should disconnect the old uplink on the same band first and report it', async() => {
      staChandef = {channel: 36, freq: 5180, width: 80, center1: 5210};
      expect(await platform.prepareSelectWifi("wlan0", "TerryGold")).to.equal(true);
      expect(stub.matching("disconnect")).to.have.lengthOf(1);
      expect(stub.matching("chan_switch")).to.have.lengthOf(1);
    });
    it('should use 2.4G when the uplink has no usable 5G', async() => {
      platform._switchedTo = 2412;
      apChandef = {channel: 6, freq: 2437, width: 20, center1: 2437};
      await platform.prepareSelectWifi("wlan0", "terry Purple");
      expect(stub.matching("chan_switch")).to.eql([stub.matching("chan_switch")[0]]);
      expect(stub.matching("chan_switch")[0]).to.include("wlan24g_a chan_switch 5 2412 ");
    });
    it('should prefer the scan the app just did over what the STA has seen', async() => {
      platform._switchedTo = 5240;
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "20:6D:31:EF:B3:70", freq: 5240, signal: -40, flags: [], ssid: "terryPurple"},
        {mac: "20:6D:31:EF:B3:71", freq: 2412, signal: -20, flags: [], ssid: "terryPurple"},
      ]};
      await platform.prepareSelectWifi("wlan0", "terryPurple");
      expect(stub.matching("scan_results")).to.eql([]);
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5240 ");
    });
    it('should use the BSSID the switch asks for', async() => {
      platform._switchedTo = 2432;
      apChandef = {channel: 6, freq: 2437, width: 20, center1: 2437};
      expect(await platform.prepareSelectWifi("wlan0", "TerryGold", "20:6d:31:61:00:0e")).to.equal(false);
      expect(stub.matching("chan_switch")[0]).to.include("wlan24g_a chan_switch 5 2432 ");
    });
    it('should move the AP to where a BSSID was last seen when no scan has it, without holding the STA', async() => {
      platform._switchedTo = 5240;
      expect(await platform.prepareSelectWifi("wlan0", "SGoldX", "3a:6d:31:71:bf:07", undefined, 5240)).to.equal(false);
      expect(stub.matching("chan_switch")).to.have.lengthOf(1);
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5240 ");
      expect(paused).to.eql([]);
      expect(band("5g").state).to.equal("STATE_NORMAL");
    });
    it('should take a scan of the BSSID over where it was last seen', async() => {
      await platform.prepareSelectWifi("wlan0", "TerryGold", "20:6d:31:61:00:0f", undefined, 5745);
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5200 ");
    });
    it('should not move the AP to where a BSSID was last seen outside the scan_freq of the network', async() => {
      stub.outputFor("scan_freq", "2412 2437");
      await platform.prepareSelectWifi("wlan0", "SGoldX", "3a:6d:31:71:bf:07", 3, 5240);
      expect(stub.matching("chan_switch")).to.eql([]);
    });
    it('should ignore an old scan', async() => {
      ncm.lastWlanScan = {ts: Date.now() - 700000, wlans: [{mac: "x", freq: 5240, signal: -40, flags: [], ssid: "TerryGold"}]};
      await platform.prepareSelectWifi("wlan0", "TerryGold");
      // falls back to the STA's results, where TerryGold is on 5200
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5200 ");
    });
    it('should stop the 5G AP when the uplink is on several 5G channels', async() => {
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "F0:B0:52:E0:89:DC", freq: 5260, signal: -60, flags: [], ssid: "venue"},
        {mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"},
        {mac: "D4:68:4D:FE:CD:CC", freq: 5805, signal: -70, flags: [], ssid: "venue"},
        {mac: "C8:08:73:ED:92:38", freq: 2437, signal: -50, flags: [], ssid: "venue"},
      ]};
      expect(await platform.prepareSelectWifi("wlan0", "venue")).to.equal(false);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(stub.matching("disconnect")).to.eql([]);
      expect(paused).to.eql(["5g"]);
      // stopped right away, not after the 2 second restart timer
      expect(stub.matching("systemctl stop firerouter_hostapd@band_5g")).to.have.lengthOf(1);
      expect(band("5g").state).to.equal("STATE_AP_SILENCE");
      expect(band("2.4g").state).to.equal("STATE_NORMAL");
      // the first attempt in the silence period extends it
      const silenceEndTs = band("5g").silenceEndTs;
      await new Promise(resolve => setTimeout(resolve, 5));
      await auth(5805, "venue");
      expect(band("5g").silenceEndTs).to.be.above(silenceEndTs);
      expect(stub.matching("chan_switch")).to.eql([]);
    });
    it('should switch the AP when several BSSes share one 5G channel', async() => {
      platform._switchedTo = 5805;
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"},
        {mac: "D4:68:4D:FE:CD:CC", freq: 5805, signal: -70, flags: [], ssid: "venue"},
        {mac: "C8:08:73:ED:92:38", freq: 2437, signal: -50, flags: [], ssid: "venue"},
      ]};
      await platform.prepareSelectWifi("wlan0", "venue");
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5805 ");
      expect(paused).to.eql([]);
    });
    it('should switch the AP to a BSSID the switch asks for on an uplink with several 5G channels', async() => {
      platform._switchedTo = 5805;
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "F0:B0:52:E0:89:DC", freq: 5260, signal: -60, flags: [], ssid: "venue"},
        {mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"},
      ]};
      await platform.prepareSelectWifi("wlan0", "venue", "f0:b0:52:e0:5d:2c");
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5805 ");
      expect(paused).to.eql([]);
    });
    it('should stop a 5G AP that is not running yet, so that a pending restart keeps it stopped', async() => {
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "F0:B0:52:E0:89:DC", freq: 5260, signal: -60, flags: [], ssid: "venue"},
        {mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"},
      ]};
      apChandef = null;
      await platform.prepareSelectWifi("wlan0", "venue");
      expect(paused).to.eql(["5g"]);
      expect(band("5g").state).to.equal("STATE_AP_SILENCE");
      expect(stub.matching("systemctl stop firerouter_hostapd@band_5g")).to.have.lengthOf(1);
    });
    it('should keep an ongoing silence period for at least 45 seconds', async() => {
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "F0:B0:52:E0:89:DC", freq: 5260, signal: -60, flags: [], ssid: "venue"},
        {mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"},
      ]};
      band("5g").state = "STATE_AP_SILENCE";
      // about to end, e.g. 5 seconds after the STA joined another saved uplink
      band("5g").silenceEndTs = Date.now() + 5000;
      await platform.prepareSelectWifi("wlan0", "venue");
      expect(band("5g").silenceEndTs).to.be.within(Date.now() + 44000, Date.now() + 46000);
      expect(paused).to.eql([]);
      const later = Date.now() + 100000;
      band("5g").silenceEndTs = later;
      await platform.prepareSelectWifi("wlan0", "venue");
      expect(band("5g").silenceEndTs).to.equal(later);
    });
    it('should leave the 5G band alone without a configured 5G AP', async() => {
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "F0:B0:52:E0:89:DC", freq: 5260, signal: -60, flags: [], ssid: "venue"},
        {mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"},
      ]};
      platform._getPrimaryAPInterface = async () => null;
      await platform.prepareSelectWifi("wlan0", "venue");
      expect(paused).to.eql([]);
      expect(band("5g").state).to.equal("STATE_NORMAL");
      expect(stub.matching("systemctl stop")).to.eql([]);
    });
    it('should prepare the AP for the network the app added last before wpa_supplicant starts', async() => {
      const networks = [{ssid: "TerryGold"}, {ssid: "venue"}];
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "20:6D:31:61:00:0F", freq: 5200, signal: -40, flags: [], ssid: "TerryGold"},
        {mac: "F0:B0:52:E0:89:DC", freq: 5260, signal: -60, flags: [], ssid: "venue"},
        {mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"},
      ]};
      await platform.prepareWpaSupplicantStart("wlan0", networks);
      expect(paused).to.eql(["5g"]);
      expect(stub.matching("systemctl stop firerouter_hostapd@band_5g")).to.have.lengthOf(1);
      expect(stub.matching("chan_switch")).to.eql([]);

      band("5g").state = "STATE_NORMAL";
      paused = [];
      platform._switchedTo = 5805;
      ncm.lastWlanScan.wlans = ncm.lastWlanScan.wlans.filter(w => w.freq !== 5260);
      await platform.prepareWpaSupplicantStart("wlan0", networks);
      expect(paused).to.eql([]);
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5805 ");
    });
    it('should not prepare the AP for another interface or without networks', async() => {
      ncm.lastWlanScan = {ts: Date.now(), wlans: [{mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"}]};
      await platform.prepareWpaSupplicantStart("wlan1", [{ssid: "venue"}]);
      await platform.prepareWpaSupplicantStart("wlan0", []);
      await platform.prepareWpaSupplicantStart("wlan0", undefined);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(paused).to.eql([]);
    });
    it('should give up preparing the AP when the AP state lock stays held', async() => {
      ncm.lastWlanScan = {ts: Date.now(), wlans: [
        {mac: "F0:B0:52:E0:89:DC", freq: 5260, signal: -60, flags: [], ssid: "venue"},
        {mac: "F0:B0:52:E0:5D:2C", freq: 5805, signal: -55, flags: [], ssid: "venue"},
      ]};
      // a channel switch on an authentication attempt holds the lock until released
      let release;
      platform._switchAPChannel = () => new Promise(resolve => { release = () => resolve(true); });
      const holding = auth(5200);
      while (!release)
        await new Promise(resolve => setTimeout(resolve, 10));
      const t0 = Date.now();
      await platform.prepareWpaSupplicantStart("wlan0", [{ssid: "venue"}]);
      expect(Date.now() - t0).to.be.within(2900, 5000);
      expect(paused).to.eql([]);
      expect(stub.matching("systemctl stop firerouter_hostapd")).to.eql([]);
      expect(band("5g").state).to.equal("STATE_NORMAL");
      release();
      await holding;
    });
    it('should leave the AP alone without a scan result or when it is already there', async() => {
      await platform.prepareSelectWifi("wlan0", "Unknown");
      apChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      await platform.prepareSelectWifi("wlan0", "TerryGold");
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(stub.matching("disconnect")).to.eql([]);
    });
  });

  describe('widening the AP to the STA', function() {
    beforeEach(() => {
      platform.skipDFSCAC = async () => { stub.calls.push("skip cac"); };
      // the AP comes back at the STA's width once the switch was issued
      platform._getChandef = async (intf) => {
        if (intf === "wlan0")
          return staChandef;
        return stub.matching("chan_switch").length && widenedAP ? widenedAP : apChandef;
      };
    });
    let widenedAP;

    it('should switch a narrower 5G AP to the STA width and skip the CAC within the uplink channel', async() => {
      staChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      apChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      widenedAP = staChandef;
      // the AP waits for a CAC, which is over once it is skipped
      stub.outputFor("status", "state=DFS\n");
      platform.skipDFSCAC = async () => { stub.calls.push("skip cac"); stub.outputFor("status", "state=ENABLED\n"); };
      await platform._widenAPToSTA();
      expect(stub.matching("chan_switch")[0]).to.include("wlan5g_a chan_switch 5 5200 sec_channel_offset=-1 center_freq1=5250 bandwidth=160 ht vht he");
      expect(stub.calls).to.include("skip cac");
    });
    it('should restart the AP at the STA width when widening keeps being rejected', async() => {
      staChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      apChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      stub.outputFor("chan_switch", "FAIL");
      expect(await platform._widenAPToSTA()).to.equal("5g");
      expect(stub.matching("chan_switch").length).to.equal(10);
      expect(stub.matching("abort_scan").length).to.equal(20);
    });
    it('should restart the AP when it does not come back at the STA width after the switch', async() => {
      staChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      apChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      widenedAP = null;
      stub.outputFor("status", "state=ENABLED\n");
      expect(await platform._widenAPToSTA()).to.equal("5g");
      expect(stub.matching("chan_switch")).to.have.lengthOf(1);
      expect(stub.matching(" status")).to.have.lengthOf(25);
    });
    it('should not restart the AP once it is back at the STA width', async() => {
      staChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      apChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      widenedAP = staChandef;
      stub.outputFor("status", "state=ENABLED\n");
      expect(await platform._widenAPToSTA()).to.equal(undefined);
    });
    it('should widen a 2.4G AP to a 40 MHz STA', async() => {
      staChandef = {channel: 5, freq: 2432, width: 40, center1: 2442};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      widenedAP = staChandef;
      stub.outputFor("status", "state=ENABLED\n");
      await platform._widenAPToSTA();
      expect(stub.matching("chan_switch")[0]).to.include("wlan24g_a chan_switch 5 2432 sec_channel_offset=1 center_freq1=2442 bandwidth=40 ht he");
    });
    it('should leave the AP alone when it is as wide, on another primary channel or not running', async() => {
      staChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      apChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      await platform._widenAPToSTA();
      apChandef = {channel: 48, freq: 5240, width: 80, center1: 5210};
      staChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      await platform._widenAPToSTA();
      apChandef = null;
      await platform._widenAPToSTA();
      expect(stub.matching("chan_switch")).to.eql([]);
    });
  });

  describe('following the STA channel after it connected', function() {
    const ncm = require('../../core/network_config_mgr.js');
    const origNcm = {acquireConfigRWLock: ncm.acquireConfigRWLock, getActiveConfig: ncm.getActiveConfig};
    let steps;
    beforeEach(() => {
      steps = [];
      ncm.acquireConfigRWLock = async (f) => { steps.push("lock"); return f(); };
      ncm.getActiveConfig = async () => ({});
      platform._applyHostapdConfig = async () => { steps.push("hostapd"); return true; };
      platform._widenAPToSTA = async () => { steps.push("widen"); };
      platform._restoreMovedAP = async () => { steps.push("restore"); };
    });
    afterEach(() => {
      Object.assign(ncm, origNcm);
    });

    it('should widen the AP and move a moved AP back first, then bring the hostapd config to the STA channel', async() => {
      await platform._followSTAChannel();
      expect(steps).to.eql(["widen", "restore", "lock", "hostapd"]);
    });
    it('should reapply the whole config when applying only hostapd fails', async() => {
      platform._applyHostapdConfig = async () => { steps.push("hostapd"); return false; };
      const origTry = ncm.tryApplyConfig;
      ncm.tryApplyConfig = async () => { steps.push("full"); };
      try {
        await platform._followSTAChannel();
      } finally {
        ncm.tryApplyConfig = origTry;
      }
      expect(steps).to.eql(["widen", "restore", "lock", "hostapd", "full"]);
    });
    it('should restart the AP only after the config sync when widening failed', async() => {
      platform._widenAPToSTA = async () => { steps.push("widen"); return "5g"; };
      platform.scheduleHostapdRestart = (b) => steps.push(`restart ${b}`);
      await platform._followSTAChannel();
      expect(steps).to.eql(["widen", "restore", "lock", "hostapd", "restart 5g"]);
    });
    it('should let only the config sync keep an AP that already runs at the STA channel and width', async() => {
      staChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      apChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      let seen;
      platform._applyHostapdConfig = async () => { seen = Object.assign({}, platform.hostapdSyncKeep); return true; };
      await platform._followSTAChannel();
      expect(seen).to.eql({"5g": {freq: 5200, width: 160}});
      expect(platform.hostapdSyncKeep).to.eql({});
    });
    it('should not keep an AP that is not at the STA width, nor after a failed sync', async() => {
      staChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      apChandef = {channel: 40, freq: 5200, width: 80, center1: 5210};
      let seen;
      platform._applyHostapdConfig = async () => { seen = Object.assign({}, platform.hostapdSyncKeep); return true; };
      await platform._followSTAChannel();
      expect(seen).to.eql({});
      apChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
      const origTry = ncm.tryApplyConfig;
      ncm.tryApplyConfig = async () => { seen = Object.assign({}, platform.hostapdSyncKeep); };
      platform._applyHostapdConfig = async () => { throw new Error("boom"); };
      try {
        await platform._followSTAChannel();
      } finally {
        ncm.tryApplyConfig = origTry;
      }
      expect(seen).to.eql({});
    });
    it('should leave the config to the end of a silence period', async() => {
      platform.apStateAutomata.bands["2.4g"].state = "STATE_AP_SILENCE";
      await platform._followSTAChannel();
      expect(steps).to.eql(["widen", "restore"]);
    });
  });

  describe('moving the AP back after an uplink attempt', function() {
    const moved24 = {channel: 1, freq: 2412, width: 40, center1: 2422};
    // a finished switch with its retries collected, fire(i) runs the i-th retry and waits for it
    const finishCollecting = async (kept) => {
      const timers = [];
      const runs = [];
      const restore = platform._restoreMovedAP.bind(platform);
      platform._restoreMovedAP = (mode) => { const p = restore(mode); runs.push(p); return p; };
      const origSetTimeout = global.setTimeout;
      const collect = () => { global.setTimeout = (f, ms) => { timers.push({f, ms}); return 0; }; };
      collect();
      try {
        await platform.onSwitchWifiFinished("wlan0", kept);
      } finally {
        global.setTimeout = origSetTimeout;
      }
      const fire = async (i) => {
        collect();
        try {
          const n = runs.length;
          timers[i].f();
          if (runs.length > n)
            await runs[runs.length - 1];
          await new Promise(resolve => setImmediate(resolve));
        } finally {
          global.setTimeout = origSetTimeout;
        }
      };
      return {timers, runs, fire};
    };

    it('should remember where the AP ran before the first switch only', async() => {
      platform._switchedTo = 5200;
      await auth(5200);
      expect(platform._movedFromChandef).to.eql({"5g": {channel: 36, freq: 5180, width: 160, center1: 5250}});
      platform._switchedTo = 5240;
      await platform._switchAPChannel("5g", "wlan5g_a", 5240, {channel: 40, freq: 5200, width: 80, center1: 5210});
      expect(platform._movedFromChandef["5g"].freq).to.equal(5180);
    });
    it('should not move the AP again for a retry of the same uplink within the backoff', async() => {
      platform._switchedTo = 5200;
      await auth(5200);
      await auth(5240);
      expect(stub.matching("chan_switch")).to.have.lengthOf(1);
      expect(band("5g").attemptedSSIDs.get("uplink").count).to.equal(1);
    });
    it('should not remember a switch that was not done', async() => {
      stub.outputFor("chan_switch", "FAIL");
      await auth(5200);
      expect(platform._movedFromChandef).to.eql({});
    });
    it('should move the AP of the other band back to its channel and width', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      platform._switchedTo = 2412;
      platform._switchedWidth = 40;
      staChandef = {channel: 149, freq: 5745, width: 80, center1: 5775};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      await platform._restoreMovedAP();
      expect(stub.matching("chan_switch")).to.have.lengthOf(1);
      expect(stub.matching("chan_switch")[0]).to.include("wlan24g_a chan_switch 5 2412 sec_channel_offset=1 center_freq1=2422 bandwidth=40 ht he");
      expect(platform._movedFromChandef).to.eql({});
    });
    it('should leave the AP on the STA band to follow the STA, and drop where it ran outside a switch', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      staChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      expect(await platform._restoreMovedAP()).to.equal(false);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(platform._movedFromChandef).to.eql({});
    });
    it('should keep where the AP ran on the STA band while a switch runs, and move it back once the switch reverts', async() => {
      const ncm = require('../../core/network_config_mgr.js');
      const origSwitching = ncm.isSwitchingWifi;
      platform._movedFromChandef = {"2.4g": moved24};
      staChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      ncm.isSwitchingWifi = () => true;
      try {
        await platform._restoreMovedAP();
      } finally {
        ncm.isSwitchingWifi = origSwitching;
      }
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
      // a test only switch is reverted: the STA left the band
      staChandef = null;
      platform._switchedTo = 2412;
      platform._switchedWidth = 40;
      const {fire} = await finishCollecting(false);
      await fire(0);
      expect(stub.matching("chan_switch")[0]).to.include("wlan24g_a chan_switch 5 2412 sec_channel_offset=1 center_freq1=2422 bandwidth=40 ht he");
      expect(platform._movedFromChandef).to.eql({});
    });
    it('should drop where the AP ran on the STA band once a switch keeps its uplink', async() => {
      platform._movedFromChandef = {"5g": {channel: 48, freq: 5240, width: 80, center1: 5210}};
      staChandef = {channel: 149, freq: 5745, width: 80, center1: 5775};
      apChandef = {channel: 149, freq: 5745, width: 80, center1: 5775};
      await platform.onSwitchWifiFinished("wlan0", true);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(platform._movedFromChandef).to.eql({});
    });
    it('should wait for the STA to leave the uplink a switch reverted before moving the AP of its band back', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      staChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      const timers = [];
      const origSetTimeout = global.setTimeout;
      global.setTimeout = (f, ms) => { timers.push(ms); return 0; };
      try {
        await platform.onSwitchWifiFinished("wlan0", false);
      } finally {
        global.setTimeout = origSetTimeout;
      }
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
      expect(timers).to.eql([10000]);
    });
    it('should give up moving the AP back when the STA joins another channel of its band meanwhile', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      platform._switchedTo = 2412;
      platform._switchedWidth = 40;
      // the STA is off any channel when the restore starts, and on the target's 2.4G channel by the first attempt
      let reads = 0;
      const getChandef = platform._getChandef;
      platform._getChandef = async (intf) => intf === "wlan0" ? (reads++ ? {channel: 6, freq: 2437, width: 20, center1: 2437} : null) : getChandef(intf);
      expect(await platform._restoreMovedAP("reverted")).to.equal(true);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
    });
    it('should keep where the AP ran when it comes back on the channel but not at its width', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      staChandef = {channel: 149, freq: 5745, width: 80, center1: 5775};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      platform._switchedTo = 2412;
      expect(await platform._restoreMovedAP()).to.equal(true);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
    });
    it('should not spend a retry while another switch runs', async() => {
      const ncm = require('../../core/network_config_mgr.js');
      const origSwitching = ncm.isSwitchingWifi;
      platform._movedFromChandef = {"2.4g": moved24};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      stub.outputFor("chan_switch", "FAIL");
      let restores = 0;
      const restore = platform._restoreMovedAP.bind(platform);
      platform._restoreMovedAP = (mode) => { restores++; return restore(mode); };
      const timers = [];
      const origSetTimeout = global.setTimeout;
      global.setTimeout = (f, ms) => { timers.push(f); return 0; };
      try {
        await platform.onSwitchWifiFinished("wlan0", false);
        ncm.isSwitchingWifi = () => true;
        timers[0]();
        timers[1]();
      } finally {
        global.setTimeout = origSetTimeout;
        ncm.isSwitchingWifi = origSwitching;
      }
      // a reverted switch leaves the move back to its retries, both put off
      expect(restores).to.equal(0);
      expect(timers).to.have.lengthOf(3);
    });
    it('should not spend a retry while a config apply runs', async() => {
      const origApplying = pl.isApplyInProgress;
      platform._movedFromChandef = {"2.4g": moved24};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      let restores = 0;
      const restore = platform._restoreMovedAP.bind(platform);
      platform._restoreMovedAP = (mode) => { restores++; return restore(mode); };
      const timers = [];
      const origSetTimeout = global.setTimeout;
      global.setTimeout = (f, ms) => { timers.push(f); return 0; };
      try {
        await platform.onSwitchWifiFinished("wlan0", false);
        pl.isApplyInProgress = () => true;
        timers[0]();
        timers[1]();
      } finally {
        global.setTimeout = origSetTimeout;
        pl.isApplyInProgress = origApplying;
      }
      // the apply may have moved the AP for its uplink, the retries are put off
      expect(restores).to.equal(0);
      expect(timers).to.have.lengthOf(3);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
      expect(stub.calls.filter(c => c.includes("chan_switch"))).to.be.empty;
    });
    it('should drop the retries after a reverted switch once a config apply starts a new uplink', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      let restores = 0;
      const restore = platform._restoreMovedAP.bind(platform);
      platform._restoreMovedAP = (mode) => { restores++; return restore(mode); };
      platform._switchAPChannelForUplink = async () => false;
      platform._pinUplinkBSS = async () => {};
      const timers = [];
      const origSetTimeout = global.setTimeout;
      global.setTimeout = (f, ms) => { timers.push(f); return 0; };
      try {
        await platform.onSwitchWifiFinished("wlan0", false);
        await platform.prepareWpaSupplicantStart("wlan0", [{ssid: "NewUplink", psk: "x"}]);
        timers[0]();
      } finally {
        global.setTimeout = origSetTimeout;
      }
      // the new uplink's connection moves the AP back, a retry would switch the channel while the STA joins it
      expect(restores).to.equal(0);
      expect(timers).to.have.lengthOf(1);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
      expect(stub.calls.filter(c => c.includes("chan_switch"))).to.be.empty;
    });
    it('should drop the retries after a reverted switch once a config apply restarts the STA with no new uplink', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      const timers = [];
      const origSetTimeout = global.setTimeout;
      global.setTimeout = (f, ms) => { timers.push(f); return 0; };
      let restores = 0;
      platform._restoreMovedAP = async () => { restores++; return false; };
      try {
        await platform.onSwitchWifiFinished("wlan0", false);
        await platform.prepareWpaSupplicantStart("wlan0", []);
        timers[0]();
      } finally {
        global.setTimeout = origSetTimeout;
      }
      expect(restores).to.equal(0);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
    });
    it('should keep the retries after a reverted switch through a wpa_supplicant start on another interface', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      const timers = [];
      const origSetTimeout = global.setTimeout;
      global.setTimeout = (f, ms) => { timers.push(f); return 0; };
      let restores = 0;
      platform._restoreMovedAP = async () => { restores++; return false; };
      try {
        await platform.onSwitchWifiFinished("wlan0", false);
        await platform.prepareWpaSupplicantStart("wlan1", [{ssid: "NewUplink", psk: "x"}]);
        timers[0]();
      } finally {
        global.setTimeout = origSetTimeout;
      }
      expect(restores).to.equal(1);
    });
    it('should not hold off a new uplink from a config apply because a failed switch tried it', async() => {
      platform._switchAPChannelForUplink = async () => false;
      platform._pinUplinkBSS = async () => {};
      platform.apStateAutomata.bands["2.4g"].attemptedSSIDs.set("TerryGold", {ts: Date.now(), count: 1});
      await platform.prepareWpaSupplicantStart("wlan0", []);
      // a restart of the same networks keeps the backoff
      expect(platform.apStateAutomata.bands["2.4g"].attemptedSSIDs.size).to.equal(1);
      await platform.prepareWpaSupplicantStart("wlan0", [{ssid: "TerryGold", psk: "x"}]);
      expect(platform.apStateAutomata.bands["2.4g"].attemptedSSIDs.size).to.equal(0);
    });
    it('should still try after a reverted switch when an authentication records its move only afterwards', async() => {
      const modes = [];
      platform._restoreMovedAP = async (mode) => { modes.push([mode, Object.keys(platform._movedFromChandef)]); return false; };
      const timers = [];
      const origSetTimeout = global.setTimeout;
      global.setTimeout = (f, ms) => { timers.push(f); return 0; };
      try {
        await platform.onSwitchWifiFinished("wlan0", false);
        // the channel switch of an authentication that was still running completes
        platform._movedFromChandef = {"2.4g": moved24};
        timers[0]();
      } finally {
        global.setTimeout = origSetTimeout;
      }
      expect(timers).to.have.lengthOf(1);
      expect(modes).to.eql([["reverted", ["2.4g"]]]);
    });
    it('should try again after a reverted switch while moving back is rejected, up to 3 times', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      stub.outputFor("chan_switch", "FAIL");
      const runs = [];
      const restore = platform._restoreMovedAP.bind(platform);
      platform._restoreMovedAP = (mode) => { const p = restore(mode); runs.push(p); return p; };
      const timers = [];
      const origSetTimeout = global.setTimeout;
      global.setTimeout = (f, ms) => { timers.push({f, ms}); return 0; };
      try {
        await platform.onSwitchWifiFinished("wlan0", false);
        for (let i = 0; i < 10 && timers.length > i; i++) {
          timers[i].f();
          await runs[runs.length - 1];
          await new Promise(resolve => setImmediate(resolve));
        }
      } finally {
        global.setTimeout = origSetTimeout;
      }
      expect(timers.map(t => t.ms)).to.eql([10000, 10000, 10000]);
      expect(runs).to.have.lengthOf(3);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
    });
    it('should keep the moves until the STA is on a channel', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      await platform._restoreMovedAP();
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
    });
    it('should move the AP back on the first retry after a reverted switch, without waiting for the STA', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      platform._switchedTo = 2412;
      platform._switchedWidth = 40;
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      await platform.onSwitchWifiFinished("wlan1", false);
      expect(stub.matching("chan_switch")).to.eql([]);
      const {timers, fire} = await finishCollecting(false);
      // the STA rejoining its previous uplink right away is not disturbed
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(timers.map(t => t.ms)).to.eql([10000]);
      await fire(0);
      expect(stub.matching("chan_switch")[0]).to.include("wlan24g_a chan_switch 5 2412 sec_channel_offset=1 center_freq1=2422 bandwidth=40 ht he");
      expect(platform._movedFromChandef).to.eql({});
    });
    it('should not move the AP back while the STA joins after a reverted switch, and try again later', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      platform._switchedTo = 2412;
      platform._switchedWidth = 40;
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      staChandef = {channel: 48, freq: 5240, width: 80, center1: 5210};
      let wpaStates = ["AUTHENTICATING"];
      stub.outputFor("-i wlan0 status", () => `wpa_state=${wpaStates.length > 1 ? wpaStates.shift() : wpaStates[0]}\n`);
      const {timers, fire} = await finishCollecting(false);
      await fire(0);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
      // between two attempts of the STA when the move back starts, joining again by the channel switch
      wpaStates = ["SCANNING", "AUTHENTICATING"];
      await fire(1);
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
      // joined
      wpaStates = ["COMPLETED"];
      await fire(2);
      expect(timers.map(t => t.ms)).to.eql([10000, 10000, 10000]);
      expect(stub.matching("chan_switch")[0]).to.include("wlan24g_a chan_switch 5 2412 sec_channel_offset=1 center_freq1=2422 bandwidth=40 ht he");
      expect(platform._movedFromChandef).to.eql({});
    });
    it('should keep where the AP ran when moving it back is rejected or does not complete, to try again', async() => {
      platform._movedFromChandef = {"2.4g": moved24};
      staChandef = {channel: 149, freq: 5745, width: 80, center1: 5775};
      apChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      stub.outputFor("chan_switch", "FAIL");
      await platform._restoreMovedAP();
      expect(stub.matching("chan_switch")).to.have.lengthOf(10);
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
      // accepted, but the AP stays where it is
      stub.outputFor("chan_switch", "OK");
      await platform._restoreMovedAP();
      expect(platform._movedFromChandef).to.eql({"2.4g": moved24});
    });
    it('should bring an AP that a later attempt stops back to where it ran before it was moved', async() => {
      platform._movedFromChandef = {"5g": {channel: 149, freq: 5745, width: 80, center1: 5775}};
      await auth(5260);
      expect(band("5g").state).to.equal("STATE_AP_SILENCE");
      expect(platform._pausedChandef["5g"]).to.eql({channel: 149, freq: 5745, width: 80, center1: 5775});
      expect(platform._movedFromChandef).to.eql({});
    });
    it('should not move the AP back to a channel that needs a CAC, nor while it is stopped or already there', async() => {
      staChandef = {channel: 5, freq: 2432, width: 20, center1: 2432};
      apChandef = {channel: 36, freq: 5180, width: 80, center1: 5210};
      platform._movedFromChandef = {"5g": {channel: 52, freq: 5260, width: 80, center1: 5290}};
      await platform._restoreMovedAP();
      platform._movedFromChandef = {"5g": {channel: 36, freq: 5180, width: 80, center1: 5210}};
      await platform._restoreMovedAP();
      platform._movedFromChandef = {"5g": {channel: 149, freq: 5745, width: 80, center1: 5775}};
      band("5g").state = "STATE_AP_SILENCE";
      await platform._restoreMovedAP();
      expect(stub.matching("chan_switch")).to.eql([]);
      expect(platform._movedFromChandef).to.eql({});
    });
  });

  describe('hostapd restart', function() {
    this.timeout(20000);
    const fsp = require('fs').promises;
    const origFs = {writeFile: fsp.writeFile, unlink: fsp.unlink};
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const restarts = () => stub.matching("systemctl");
    beforeEach(() => {
      fsp.writeFile = async () => {};
      fsp.unlink = async () => {};
      platform._mergeHostapdConfig = async () => ["interface=wlan5g_a", "channel=40", ""];
      apChandef = {channel: 40, freq: 5200, width: 160, center1: 5250};
    });
    afterEach(() => {
      Object.assign(fsp, origFs);
    });

    it('should restart for a config change', async() => {
      platform.scheduleHostapdRestart("5g");
      await sleep(2300);
      expect(restarts()).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g", "sudo systemctl start firerouter_hostapd@band_5g"]);
    });
    // as _followSTAChannel does around its apply
    const scheduleFromSync = (keep) => {
      platform.hostapdSyncKeep["5g"] = keep;
      platform.scheduleHostapdRestart("5g");
      platform.hostapdSyncKeep = {};
    };
    it('should keep an AP running where the config sync expects it, once', async() => {
      scheduleFromSync({freq: 5200, width: 160});
      await sleep(2300);
      expect(restarts()).to.eql([]);
      expect(platform.hostapdKeepRunning["5g"]).to.equal(undefined);
      platform.scheduleHostapdRestart("5g");
      await sleep(2300);
      expect(restarts()).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g", "sudo systemctl start firerouter_hostapd@band_5g"]);
    });
    it('should restart when a later change replaces the restart of the config sync', async() => {
      // e.g. the STA moved to 2.4 GHz and its sync converted the 5 GHz AP back to its configured channel
      scheduleFromSync({freq: 5200, width: 160});
      platform.scheduleHostapdRestart("5g");
      await sleep(2300);
      expect(restarts()).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g", "sudo systemctl start firerouter_hostapd@band_5g"]);
    });
    it('should restart when the AP is not where the sync expects it, or its interfaces were recreated', async() => {
      scheduleFromSync({freq: 5200, width: 80});
      await sleep(2300);
      expect(restarts().length).to.equal(2);
      platform._markAPInterfaceReset({name: "wlan5g_a", networkConfig: {band: "5g"}});
      scheduleFromSync({freq: 5200, width: 160});
      await sleep(2300);
      expect(restarts().length).to.equal(4);
    });
    it('should decide only once a running apply is done', async() => {
      let release;
      const held = pl.acquireApplyLock(() => new Promise(resolve => { release = resolve; }));
      platform.scheduleHostapdRestart("5g");
      await sleep(2300);
      expect(restarts()).to.eql([]);
      release();
      await held;
      await sleep(100);
      expect(restarts()).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g", "sudo systemctl start firerouter_hostapd@band_5g"]);
    });
    it('should run only the latest of the tasks that waited for the apply lock', async() => {
      // the sync applies two AP instances of the band, the first restart task fires while the sync still holds the lock
      let release;
      const held = pl.acquireApplyLock(() => new Promise(resolve => { release = resolve; }));
      scheduleFromSync({freq: 5200, width: 160});
      await sleep(2300);
      scheduleFromSync({freq: 5200, width: 160});
      await sleep(2300);
      release();
      await held;
      await sleep(100);
      expect(restarts()).to.eql([]);
      const held2 = pl.acquireApplyLock(() => new Promise(resolve => { release = resolve; }));
      scheduleFromSync({freq: 5200, width: 160});
      await sleep(2300);
      platform.scheduleHostapdRestart("5g");
      await sleep(2300);
      release();
      await held2;
      await sleep(100);
      expect(restarts()).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g", "sudo systemctl start firerouter_hostapd@band_5g"]);
    });
    it('should treat 2g as the 2.4 GHz band when marking recreated AP interfaces', async() => {
      platform._markAPInterfaceReset({name: "wlan24g_a", networkConfig: {band: "2g"}});
      platform._markAPInterfaceReset({name: "wlan0", networkConfig: {band: "5g"}});
      expect(platform.apIntfReset).to.eql({"2.4g": true});
    });
  });
});
