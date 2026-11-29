const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

// Allow requests from your Shopify store
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// In-memory store
const claims = {};

app.get('/', (req, res) => {
  res.send('Stellar Shards Registry is running');
});

app.get('/check/:serial', (req, res) => {
  const serial = req.params.serial.toUpperCase();
  if (claims[serial]) {
    return res.json({ claimed: true, owner: claims[serial].name });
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

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
