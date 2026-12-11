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

const fs = require('fs');
const routing = require('../../util/routing.js');
const stub = require('./stub_exec.js');
const OpenVPNInterfacePlugin = stub.load(require.resolve('../../plugins/interface/openvpn_intf_plugin.js'));

describe('Test openvpn interface plugin', function(){
  this.timeout(30000);

  const SUBNET6 = "fd59:966b:15d3:3d55::/64";
  let origAddRoute, origReadFile, routes, readPaths;

  beforeEach(() => {
    stub.reset();
    routes = [];
    readPaths = [];
    origAddRoute = routing.addRouteToTable;
    origReadFile = fs.readFileAsync;
    routing.addRouteToTable = async (dest, gateway, intf, tableName, preference, af, replace) => {
      routes.push({dest, gateway, intf, tableName, af, replace});
    };
    fs.readFileAsync = async (p) => {
      readPaths.push(p);
      if (p.endsWith("server.subnet6")) return `${SUBNET6}\n`;
      if (p.endsWith("server.gateway6")) return "fd59:966b:15d3:3d55::2\n";
      throw new Error(`ENOENT ${p}`);
    };
  });

  afterEach(() => {
    routing.addRouteToTable = origAddRoute;
    fs.readFileAsync = origReadFile;
  });

  describe('IPv6 pool routes', function(){
    // DCO drops a packet when the route back to its source has a nexthop that is no peer, so the
    // pool route must be on-link, and replace must overwrite a `via` route left by an older version
    it('should replace the pool route in all four tables without a gateway', async()=> {
      const plugin = stub.build(OpenVPNInterfacePlugin, "tun_fwvpn", {type: "server", instance: "server"});
      await plugin.changeIpv6RoutingTables();
      expect(routes.map(r => r.tableName)).to.have.members(
        [routing.RT_WAN_ROUTABLE, routing.RT_LAN_ROUTABLE, "tun_fwvpn_local", "tun_fwvpn_default"]);
      for (const r of routes) {
        expect(r.dest).to.be.equal(SUBNET6);
        expect(r.gateway, `gateway in ${r.tableName}`).to.be.null;
        expect(r.intf).to.be.equal("tun_fwvpn");
        expect(r.af).to.be.equal(6);
        expect(r.replace, `replace in ${r.tableName}`).to.be.true;
      }
      expect(readPaths.filter(p => p.endsWith(".gateway6")).length).to.be.equal(0);
    });

    it('should leave lan_routable alone for an isolated server', async()=> {
      const plugin = stub.build(OpenVPNInterfacePlugin, "tun_fwvpn", {type: "server", instance: "server", isolated: true});
      await plugin.changeIpv6RoutingTables();
      expect(routes.map(r => r.tableName)).to.have.members(
        [routing.RT_WAN_ROUTABLE, "tun_fwvpn_local", "tun_fwvpn_default"]);
    });

    it('should add no route when the subnet6 file is missing', async()=> {
      fs.readFileAsync = async (p) => { throw new Error(`ENOENT ${p}`); };
      const plugin = stub.build(OpenVPNInterfacePlugin, "tun_fwvpn", {type: "server", instance: "server"});
      await plugin.changeIpv6RoutingTables();
      expect(routes.length).to.be.equal(0);
    });
  });
});
