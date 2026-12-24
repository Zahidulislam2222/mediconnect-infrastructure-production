// Answers the two Parameter Store calls a service makes when it starts, with invented values, on this computer only.
// See docs/GETTING-STARTED.md, "Start one service on your computer".
import http from 'node:http';
import { randomBytes } from 'node:crypto';
const key = randomBytes(32).toString('base64');
const value = name => name.endsWith('phi_data_key') ? key : name.includes('user_pool_id_eu') ? 'eu-central-1_FAKEPOOL1' : name.includes('user_pool_id') ? 'us-east-1_FAKEPOOL1' : 'local-fake';
http.createServer((req, res) => {
  let body = ''; req.on('data', part => body += part).on('end', () => {
    const target = String(req.headers['x-amz-target']);
    console.log(target);
    const input = body ? JSON.parse(body) : {};
    res.setHeader('content-type', 'application/x-amz-json-1.1');
    if (target === 'AmazonSSM.GetParameters') return res.end(JSON.stringify({ Parameters: input.Names.map(Name => ({ Name, Value: value(Name), Type: 'SecureString' })), InvalidParameters: [] }));
    if (target === 'AmazonSSM.GetParameter') return res.end(JSON.stringify({ Parameter: { Name: input.Name, Value: value(input.Name), Type: 'SecureString' } }));
    res.statusCode = 400; res.end(JSON.stringify({ __type: 'UnsupportedOperation' }));
  });
}).listen(4599, '127.0.0.1', () => console.log('stand-in on 127.0.0.1:4599'));
