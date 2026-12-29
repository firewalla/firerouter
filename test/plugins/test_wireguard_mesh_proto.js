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

// Off-box: mesh control messages naming "__proto__" or other Object.prototype members must not write to shared prototypes

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const { WireguardMeshAutomata } = stub.load(require.resolve('../../plugins/interface/wireguard_intf_plugin.js'));

describe('Test WireGuard mesh messages with prototype keys', function() {
  const self = "S".repeat(43) + "=";
  const peerA = "A".repeat(43) + "=";
  const peerB = "B".repeat(43) + "=";
  const config = {ipv4: "10.0.0.1/24", peers: [
    {publicKey: peerA, allowedIPs: ["10.0.0.2/32"]},
    {publicKey: peerB, allowedIPs: ["10.0.0.3/32"]}
  ]};
  const polluted = ["v4", "ts4", "port4", "v6", "ts6", "port6", "router"];
  let automata;

  beforeEach(() => {
    automata = new WireguardMeshAutomata("wg0", self, config);
  });
  afterEach(() => {
    for (const k of polluted) {
      delete Object.prototype[k];
      delete Object[k];
    }
  });

  it('ignores peer endpoint info for "__proto__" and "constructor"', async() => {
    const now = Math.floor(Date.now() / 1000);
    const msg = {type: "msg:peer_endpoint_info", from: peerA, asRouter: true};
    // JSON.parse keeps "__proto__" as an own key, as it arrives off the wire
    msg.peers = JSON.parse(`{"__proto__": {"v4": "6.6.6.6", "ts4": ${now}, "port": 51820, "v6": "2001:db8::6", "ts6": ${now}},
      "constructor": {"v4": "6.6.6.6", "ts4": ${now}, "port": 51820},
      "${peerB}": {"v4": "1.2.3.4", "ts4": ${now}, "port": 51820}}`);
    await automata.handlePeerEndpointInfoMsg(msg);
    for (const k of polluted) {
      expect({}[k], k).to.equal(undefined);
      expect(Object[k], k).to.equal(undefined);
    }
    expect(automata.peerInfo[peerB].v4).to.equal("1.2.3.4");
    expect(automata.peerInfo[peerA].connected).to.eql([peerB]);
    expect(automata.peerInfo[peerA].asRouter).to.equal(true);
  });

  it('ignores a route decision to "__proto__"', async() => {
    automata.peerInfo[peerA].asRouter = true;
    await automata.handleRouteDecisionMsg({type: "msg:route_decision", from: peerA, to: "__proto__", router: peerA});
    await automata.handleRouteDecisionMsg({type: "msg:route_decision", from: peerA, to: "constructor", router: peerA});
    expect({}.router).to.equal(undefined);
    expect(Object.router).to.equal(undefined);
    await automata.handleRouteDecisionMsg({type: "msg:route_decision", from: peerA, to: peerB, router: peerA});
    expect(automata.peerInfo[peerB].router).to.equal(peerA);
  });

  it('does not answer a peer info request for "__proto__"', async() => {
    const sent = [];
    automata.socket = {send: (data) => sent.push(data)};
    await automata.handlePeerInfoRequestMsg({type: "msg:peer_info_request", from: peerA, key: "__proto__"}, {address: "10.0.0.2"});
    expect(sent).to.eql([]);
    await automata.handlePeerInfoRequestMsg({type: "msg:peer_info_request", from: peerA, key: peerB}, {address: "10.0.0.2"});
    expect(sent.length).to.equal(1);
  });

  it('still serializes peer info for the status API', () => {
    expect(Object.keys(JSON.parse(JSON.stringify(automata.getPeerInfo())))).to.eql([peerA, peerB]);
  });
});
