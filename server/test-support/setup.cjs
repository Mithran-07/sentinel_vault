if (process.env.CP1A_ISOLATED !== 'yes') throw new Error('Use python3 server/test-support/run.py <profile>');
jest.mock('dotenv/config', () => ({}));
const net = require('node:net');
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
 if (Array.isArray(args[0])) args = args[0];
 const options = typeof args[0] === 'object' ? args[0] : {port:args[0],host:typeof args[1] === 'string' ? args[1] : 'localhost'};
 const host = options.host || 'localhost';
 if (options.path || !['127.0.0.1','localhost','::1'].includes(host) || [5432,6379].includes(Number(options.port))) throw new Error('CP1A network guard rejected non-test connection');
 return original.apply(this,args);
};

