const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

// In-memory store (will reset on redeploy — we'll upgrade later)
const claims = {};

app.get('/', (req, res) => {
  res.send('Stellar Shards Registry is running');
});

// Check if a serial is already claimed
app.get('/check/:serial', (req, res) => {
  const serial = req.params.serial.toUpperCase();
  if (claims[serial]) {
    return res.json({ claimed: true, owner: claims[serial].name });
  }
  res.json({ claimed: false });
});

// Claim a serial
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
