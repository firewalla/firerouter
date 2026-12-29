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
const MRoutePlugin = stub.load(require.resolve('../../plugins/mroute/mroute_plugin.js'));

describe('Test mroute plugin', function(){
  this.timeout(30000);

  beforeEach(() => stub.reset());

  describe('routes', function(){
    // each cidr goes into an ip6tables rule, and wrapIptables hands that rule to a nested bash -c
    it('should skip a cidr with an IPv6 zone id on flush', async()=> {
      const plugin = stub.build(MRoutePlugin, "eth0",
        {routes: [{cidr: "ff0e::/16%$(touch /tmp/pwn)", oifs: []}, {cidr: "ff0e::/16", oifs: []}]});
      // the conf dir does not exist off-box, only the rules built before that matter
      await plugin.flush().catch(() => {});
      expect(stub.matching("touch /tmp/pwn").length).to.be.equal(0);
      expect(stub.matching("FR_MROUTE").filter(c => c.includes("-d ff0e::/16 ")).length).to.be.equal(1);
    });
  });
});
