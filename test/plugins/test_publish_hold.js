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
const pl = require('../../plugins/plugin_loader.js');
const event = require('../../core/event.js');
const Message = require('../../core/Message.js');
const InterfaceBasePlugin = require('../../plugins/interface/intf_base_plugin.js');

describe('Test change notifications held while a WAN takes a new uplink', function() {
  const pclient = require('../../util/redis_manager.js').getPublishClient();
  const origPublish = pclient.publishAsync;
  let published;
  const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

  beforeEach(() => {
    published = [];
    pclient.publishAsync = async (channel) => { published.push(channel); return 0; };
  });
  afterEach(async () => {
    for (const intf of ["wlan0", "wlan1"])
      await pl.releasePublishes(intf, "test cleanup");
    pclient.publishAsync = origPublish;
  });

  it('should send what was held once, when the hold ends', async () => {
    pl.holdPublishes("wlan0", "test");
    await pl.publishChangeApplied();
    await pl.publishIfaceChangeApplied();
    await pl.publishChangeApplied();
    expect(published).to.eql([]);
    await pl.releasePublishes("wlan0", "test");
    expect(published).to.eql([Message.MSG_FR_CHANGE_APPLIED, Message.MSG_FR_IFACE_CHANGE_APPLIED]);
    await pl.publishChangeApplied();
    expect(published).to.have.lengthOf(3);
  });

  it('should hold until every WAN that holds lets go', async () => {
    pl.holdPublishes("wlan0", "test");
    pl.holdPublishes("wlan1", "test");
    await pl.publishChangeApplied();
    await pl.releasePublishes("wlan0", "test");
    expect(published).to.eql([]);
    await pl.releasePublishes("wlan1", "test");
    expect(published).to.eql([Message.MSG_FR_CHANGE_APPLIED]);
  });

  it('should send nothing when nothing was held', async () => {
    pl.holdPublishes("wlan0", "test");
    await pl.releasePublishes("wlan0", "test");
    expect(published).to.eql([]);
  });

  it('should let go a while after a passed check, once', async () => {
    pl.holdPublishes("wlan0", "test");
    await pl.publishChangeApplied();
    pl.releasePublishesLater("wlan0", 20, "test");
    // a second pass does not push it out
    pl.releasePublishesLater("wlan0", 1000, "test");
    await tick(60);
    expect(published).to.eql([Message.MSG_FR_CHANGE_APPLIED]);
  });

  it('should tell whether a call started the hold', async () => {
    expect(pl.holdPublishes("wlan0", "networks changed")).to.equal(true);
    // a switch that fails then leaves the hold of the config to it
    expect(pl.holdPublishes("wlan0", "switch")).to.equal(false);
  });

  it('should keep the deadline of the first hold and whether the uplink was joined when held again', async () => {
    pl.holdPublishes("wlan0", "switch");
    const deadline = pl._publishHolds.wlan0.deadline;
    expect(pl.isPublishHoldJoined("wlan0")).to.equal(false);
    await tick(20);
    pl.holdPublishes("wlan0", "uplink joined", true);
    pl.holdPublishes("wlan0", "switch");
    expect(pl.isPublishHoldJoined("wlan0")).to.equal(true);
    expect(pl._publishHolds.wlan0.deadline).to.equal(deadline);
  });

  it('should wait past the delay of a passed check while routing is about to take the WAN', async () => {
    pl.holdPublishes("wlan0", "test");
    await pl.publishChangeApplied();
    let routingPending = true;
    pl.releasePublishesLater("wlan0", 20, "test", () => routingPending);
    await tick(80);
    expect(published).to.eql([]);
    routingPending = false;
    await tick(1100);
    expect(published).to.eql([Message.MSG_FR_CHANGE_APPLIED]);
  });

  it('should not let a passed check wait beyond the deadline', async () => {
    pl.holdPublishes("wlan0", "test");
    await pl.publishChangeApplied();
    pl._publishHolds.wlan0.deadline = Date.now() + 30;
    pl.releasePublishesLater("wlan0", 10000, "test", () => true);
    await tick(80);
    expect(published).to.eql([Message.MSG_FR_CHANGE_APPLIED]);
  });

  describe('checks of the WAN', function() {
    let plugin;
    let awaiting;
    beforeEach(() => {
      plugin = new InterfaceBasePlugin("wlan0");
      plugin.onEvent = () => {};
      awaiting = false;
      plugin.isAwaitingNewUplinkLease = async () => awaiting;
    });
    const check = (active) => plugin.propagateEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf: "wlan0", active, failures: active ? [] : [{type: "carrier"}]}));

    it('should not let go on a failed check before the WAN joined its uplink or while it awaits the lease', async () => {
      pl.holdPublishes("wlan0", "switch");
      await pl.publishChangeApplied();
      check(false);
      await tick(10);
      expect(published).to.eql([]);
      pl.holdPublishes("wlan0", "uplink joined", true);
      awaiting = true;
      check(false);
      await tick(10);
      expect(published).to.eql([]);
    });

    it('should let go on a failed check once the WAN joined its uplink and has its lease', async () => {
      pl.holdPublishes("wlan0", "uplink joined", true);
      await pl.publishChangeApplied();
      check(false);
      await tick(10);
      expect(published).to.eql([Message.MSG_FR_CHANGE_APPLIED]);
    });

    it('should not let go on a passed check from before the join, nor keep one armed before a new join', async () => {
      pl.holdPublishes("wlan0", "switch");
      await pl.publishChangeApplied();
      check(true);
      expect(pl._publishHolds.wlan0.late).to.not.equal(true);
      pl.holdPublishes("wlan0", "uplink joined", true);
      check(true);
      expect(pl._publishHolds.wlan0.late).to.equal(true);
      // joined again, e.g. after a roam: the armed release is dropped
      pl.holdPublishes("wlan0", "uplink joined", true);
      expect(pl._publishHolds.wlan0.late).to.equal(false);
      await tick(50);
      expect(published).to.eql([]);
    });

    it('should let go when a manual check of the joined WAN fails, which sends no event', async () => {
      const ncm = require('../../core/network_config_mgr.js');
      const origGet = pl.getPluginInstance;
      const intfPlugin = {isWAN: () => true, checkWanConnectivity: async () => ({active: false, carrier: true, failures: [{type: "ping"}]}),
        checkHttpStatus: async () => null, propagateEvent: () => {}};
      pl.getPluginInstance = (category, name) => category === "interface" && name === "wlan0" ? intfPlugin : origGet(category, name);
      try {
        pl.holdPublishes("wlan0", "uplink joined", true);
        await pl.publishChangeApplied();
        await ncm.checkWanConnectivity("wlan0", {});
        expect(published).to.eql([Message.MSG_FR_CHANGE_APPLIED]);
      } finally {
        pl.getPluginInstance = origGet;
      }
    });

    it('should ignore the checks of another interface', async () => {
      pl.holdPublishes("wlan0", "uplink joined", true);
      await pl.publishChangeApplied();
      plugin.propagateEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf: "eth0", active: false, failures: []}));
      await tick(10);
      expect(published).to.eql([]);
    });
  });
});
