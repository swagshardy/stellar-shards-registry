const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

const claims = {};

app.get('/', (req, res) => {
  res.send('Stellar Shards Registry is running');
});

app.get('/check/:serial', (req, res) => {
  const serial = req.params.serial.toUpperCase();
  if (claims[serial]) {
    return res.json({ claimed: true, owner: claims[serial].name, email: claims[serial].email });
  }
  res.json({ claimed: false });
});

app.post('/claim', (req, res) => {
  const { serial, name, email } = req.body;
  if (!serial || !name || !email) {
    return res.status(400).json({ error: 'Missing serial, name, or email' });
  }
  const key = serial.toUpperCase();
  if (claims[key]) {
    return res.status(409).json({ error: 'This serial is already claimed', owner: claims[key].name });
  }
  claims[key] = { name, email, date: new Date().toISOString() };
  res.json({ success: true, message: 'Serial claimed', serial: key });
});

// Transfer ownership (admin use)
app.post('/transfer', (req, res) => {
  const { serial, newName, newEmail, adminKey } = req.body;
  if (adminKey !== 'stellar-shards-admin-2027') {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  if (!serial || !newName || !newEmail) {
    return res.status(400).json({ error: 'Missing serial, newName, or newEmail' });
  }
  const key = serial.toUpperCase();
  if (!claims[key]) {
    return res.status(404).json({ error: 'Serial not found' });
  }
  const oldOwner = claims[key].name;
  claims[key] = { name: newName, email: newEmail, date: new Date().toISOString(), transferredFrom: oldOwner };
  res.json({ success: true, message: 'Ownership transferred', serial: key, newOwner: newName });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
