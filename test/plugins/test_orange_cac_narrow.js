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
const util = require('../../util/util.js');
// load the platform classes first, Platform.js on its own would require them while it is still loading
require('../../plugins/plugin_loader.js');
const OrangePlatform = stub.load(require.resolve('../../platform/orange/OrangePlatform.js'));

const AP = "wlan5g_aaaaaa";
const BSS = "wlan5g_bbbbbb";
const iwInfo = (channel, freq, width, center1) =>
  `Interface x\n\tifindex 9\n\ttype AP\n\tchannel ${channel} (${freq} MHz), width: ${width} MHz, center1: ${center1} MHz\n`;
const iwChannels = (dfsState) => [
  ...[36, 40, 44, 48].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Maximum TX power: 23.0 dBm`),
  ...[52, 56, 60, 64].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Radar detection\n\t\t  DFS state: ${dfsState} (for 100 sec)`),
  ...[149, 153, 157, 161].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Maximum TX power: 30.0 dBm`),
].join("\n");
// the 5G config fwapc converts for a 160 MHz AP once the STA is on channel 48, every section carries the channel keys
const channelKeys = (channel) => [`channel=${channel}`, "ht_capab=[LDPC][SHORT-GI-20][SHORT-GI-40][HT40-]",
  "vht_oper_chwidth=2", "vht_oper_centr_freq_seg0_idx=50", "he_oper_chwidth=2", "he_oper_centr_freq_seg0_idx=50"];
const AP160 = (channel = 48) => [
  `interface=${AP}`, "hw_mode=a", ...channelKeys(channel), "bridge=br1", "",
  `bss=${BSS}`, "ssid=b", ...channelKeys(channel), "bridge=br2", "",
];
const NARROWED = {channel: "48", vht_oper_chwidth: "1", vht_oper_centr_freq_seg0_idx: "42",
  he_oper_chwidth: "1", he_oper_centr_freq_seg0_idx: "42", ht_capab: "[LDPC][SHORT-GI-20][HT40-][SHORT-GI-40]"};

describe('Test Orange AP narrowed to the STA width to avoid a CAC', function(){
  this.timeout(30000);

  const origDelay = util.delay;
  let platform;

  beforeEach(() => {
    stub.reset();
    util.delay = async () => {};
    platform = new OrangePlatform();
    clearInterval(platform.apStateAutomataTask);
    platform._get80211PhyName = async () => "phy1";
    stub.outputFor("iw phy", iwChannels("usable"));
    stub.outputFor("iw dev wlan0 info", iwInfo(48, 5240, 80, 5210));
  });
  afterEach(() => {
    util.delay = origDelay;
  });

  it('should put every section on the STA channel and width when 52-64 need a CAC', async() => {
    const sections = platform._hostapdSections(await platform._narrowToSTAChannel("5g", AP160()));
    expect(sections[`interface=${AP}`]).to.eql(Object.assign({hw_mode: "a", bridge: "br1"}, NARROWED));
    expect(sections[`bss=${BSS}`]).to.eql(Object.assign({ssid: "b", bridge: "br2"}, NARROWED));
  });

  it('should take the STA width even when 52-64 need no CAC', async() => {
    stub.outputFor("iw phy", iwChannels("available"));
    const sections = platform._hostapdSections(await platform._narrowToSTAChannel("5g", AP160()));
    expect(sections[`interface=${AP}`]).to.include(NARROWED);
  });

  it('should keep an AP that is not wider than the STA', async() => {
    stub.outputFor("iw dev wlan0 info", iwInfo(48, 5240, 160, 5250));
    expect(await platform._narrowToSTAChannel("5g", AP160())).to.equal(null);
  });

  it('should leave an AP on another channel, or the STA on another band or not associated, to the existing paths', async() => {
    expect(await platform._narrowToSTAChannel("5g", AP160(36))).to.equal(null);
    stub.outputFor("iw dev wlan0 info", "\tchannel 6 (2437 MHz), width: 20 MHz (no HT), center1: 2437 MHz\n");
    expect(await platform._narrowToSTAChannel("5g", AP160())).to.equal(null);
    stub.outputFor("iw dev wlan0 info", "Interface wlan0\n\tifindex 7\n\ttype managed\n");
    expect(await platform._narrowToSTAChannel("5g", AP160())).to.equal(null);
    expect(await platform._narrowToSTAChannel("2.4g", AP160())).to.equal(null);
  });

  it('should leave an ACS config alone', async() => {
    const acs = AP160().map(l => l.startsWith("channel=") ? "channel=0" : l);
    expect(await platform._narrowToSTAChannel("5g", acs)).to.equal(null);
  });

  describe('hostapd restart', function() {
    const fsp = require('fs').promises;
    const origFs = {writeFile: fsp.writeFile, unlink: fsp.unlink, readFile: fsp.readFile};
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    let written;
    beforeEach(() => {
      written = null;
      fsp.writeFile = async (file, content) => { written = content; };
      fsp.unlink = async () => {};
      fsp.readFile = async () => "";
      platform._mergeHostapdConfig = async () => AP160();
      // stopped for the silence period
      stub.outputFor(`iw dev ${AP} info`, "Interface x\n\ttype AP\n");
    });
    afterEach(() => {
      Object.assign(fsp, origFs);
    });

    it('should resume the AP at the STA width so that it starts without a CAC', async() => {
      platform.scheduleHostapdRestart("5g");
      await sleep(2300);
      expect(platform._hostapdSections(written.split("\n"))[`interface=${AP}`]).to.include(NARROWED);
      expect(stub.matching("systemctl")).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g", "sudo systemctl start firerouter_hostapd@band_5g"]);
    });

    it('should resume the AP at its configured width once the STA left the band', async() => {
      stub.outputFor("iw dev wlan0 info", "\tchannel 6 (2437 MHz), width: 20 MHz (no HT), center1: 2437 MHz\n");
      platform.scheduleHostapdRestart("5g");
      await sleep(2300);
      expect(written).to.equal(AP160().join("\n"));
    });

    describe('primary interface', function() {
      const pl = require('../../plugins/plugin_loader.js');
      const origGet = pl.getPluginInstance;
      let present;
      beforeEach(() => {
        // the old hostapd deletes the interface on its way out, iw adds it back
        present = () => stub.matching("systemctl stop").length === 0 || stub.matching("interface add").length > 0;
        const intf = {name: AP, networkConfig: {band: "5g", hwAddr: "20:6d:31:aa:aa:aa"}, isInterfacePresent: async () => present()};
        pl.getPluginInstance = (category, name) => category === "interface" && name === AP ? intf : undefined;
      });
      afterEach(() => {
        pl.getPluginInstance = origGet;
      });

      // the old hostapd deleted the new primary on exit, e.g. a bss that became the primary
      it('should recreate a missing primary interface between stopping and starting hostapd', async() => {
        platform.scheduleHostapdRestart("5g");
        await sleep(2300);
        const calls = stub.matching("");
        const stop = calls.indexOf("sudo systemctl stop firerouter_hostapd@band_5g");
        const add = calls.indexOf(`sudo iw phy phy1 interface add ${AP} type __ap`);
        const mac = calls.indexOf(`sudo ip link set ${AP} address 20:6d:31:aa:aa:aa`);
        const start = calls.indexOf("sudo systemctl start firerouter_hostapd@band_5g");
        expect(stop).to.be.within(0, add);
        expect(add).to.be.below(mac);
        expect(mac).to.be.below(start);
        expect(platform.apIntfReset["5g"]).to.equal(undefined);
      });

      it('should leave an existing primary interface alone', async() => {
        present = () => true;
        platform.scheduleHostapdRestart("5g");
        await sleep(2300);
        expect(stub.matching("interface add")).to.eql([]);
        expect(stub.matching("systemctl")).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g", "sudo systemctl start firerouter_hostapd@band_5g"]);
      });

      it('should keep hostapd stopped when the primary interface cannot be recreated', async() => {
        stub.failOn("interface add");
        present = () => stub.matching("systemctl stop").length === 0;
        platform.scheduleHostapdRestart("5g");
        await sleep(2300);
        expect(stub.matching("interface add").length).to.equal(3);
        expect(stub.matching("systemctl")).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g"]);
        expect(platform.apIntfReset["5g"]).to.equal(true);
      });

      it('should not go on when hostapd fails to stop', async() => {
        stub.failOn("systemctl stop");
        platform.apIntfReset["5g"] = true;
        platform.scheduleHostapdRestart("5g");
        await sleep(2300);
        expect(stub.matching("interface add")).to.eql([]);
        expect(stub.matching("systemctl")).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g"]);
        expect(platform.apIntfReset["5g"]).to.equal(true);
      });

      it('should keep hostapd stopped when an uplink join paused the AP during the restart', async() => {
        present = () => { platform.apPause["5g"] = true; return true; };
        platform.scheduleHostapdRestart("5g");
        await sleep(2300);
        expect(stub.matching("systemctl")).to.eql(["sudo systemctl stop firerouter_hostapd@band_5g"]);
      });
    });
  });
});
