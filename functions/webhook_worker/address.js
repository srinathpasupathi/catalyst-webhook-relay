'use strict';

const dns = require('dns');
const net = require('net');

// Special-purpose IPv4 ranges: https://www.iana.org/assignments/iana-ipv4-special-registry
const blocked = new net.BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) blocked.addSubnet(address, bits, 'ipv4');

// For IPv6 only global unicast is allowed, minus documentation ranges and the ranges that wrap an IPv4 address.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new net.BlockList();
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blockedV6.addSubnet(address, bits, 'ipv6');
}

function isPublicAddress(address) {
  if (net.isIPv4(address)) return !blocked.check(address, 'ipv4');
  if (net.isIPv6(address)) return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  return false;
}

function blockedError() {
  return Object.assign(new Error('The target resolves to an address that is not public'), { code: 'BLOCKED_ADDRESS' });
}

// Used as the lookup option of https.request. The socket connects to the address returned here,
// so a second DNS answer cannot swap in a different one after the check.
function makeLookup(isAllowed = isPublicAddress, resolve = dns.lookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, found) => {
      if (err) return callback(err);
      if (!found.length || !found.every((entry) => isAllowed(entry.address))) return callback(blockedError());
      if (options.all) return callback(null, found);
      callback(null, found[0].address, found[0].family);
    });
  };
}

module.exports = { isPublicAddress, makeLookup, blockedError };
