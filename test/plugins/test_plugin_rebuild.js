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

const chai = require('chai');
const expect = chai.expect;

const pl = require('../../plugins/plugin_loader.js');

// a rollback's retry rebuilds every plugin: the flush runs in full even where the config did not change
describe('Test plugin rebuild after a failed rollback', function() {
  const instance = (flushNeeded) => {
    const calls = [];
    return {
      calls,
      name: "br0",
      networkConfig: { ipv4: "192.0.2.1/24" },
      _nextConfig: { ipv4: "192.0.2.1/24" },
      isReapplyNeeded: () => true,
      isFlushNeeded: () => flushNeeded,
      isFullFlushNeeded: () => false,
      flush: async () => { calls.push("flush"); },
      flushFast: async () => { calls.push("flushFast"); },
      unsubscribeAllChanges: () => {},
      configure: function(config) { this.networkConfig = config; }
    };
  };
  const conf = { category: "interface" };

  it('should flush in full once when marked for a rebuild, then follow the instance again', async () => {
    const i = instance(false);
    i._rebuild = true;
    await pl._flushInstance(i, conf, false, false);
    expect(i.calls).to.deep.equal(["flush"]);
    await pl._flushInstance(i, conf, false, false);
    expect(i.calls).to.deep.equal(["flush"], 'an unchanged config needs no flush afterwards');
  });

  it('should keep the incremental flush without a rebuild', async () => {
    const i = instance(true);
    await pl._flushInstance(i, conf, false, false);
    expect(i.calls).to.deep.equal(["flushFast"]);
  });

  it('should not flush in a dry run, rebuild or not', async () => {
    const i = instance(false);
    i._rebuild = true;
    await pl._flushInstance(i, conf, true, false);
    expect(i.calls).to.deep.equal([]);
  });
});
