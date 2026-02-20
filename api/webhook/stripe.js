/**
 * /api/webhook/stripe.js
 * Handles Stripe webhook events for payment processing
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// In-memory store
let downloadCodes = {};

function loadCodes() {
  try {
    const codesPath = path.join(__dirname, '../../.downloads.json');
    if (fs.existsSync(codesPath)) {
      const data = fs.readFileSync(codesPath, 'utf-8');
      downloadCodes = JSON.parse(data);
    }
  } catch (e) {
    console.log('No codes file found, starting fresh');
  }
}

function saveCodes() {
  try {
    const codesPath = path.join(__dirname, '../../.downloads.json');
    fs.writeFileSync(codesPath, JSON.stringify(downloadCodes, null, 2));
  } catch (e) {
    console.error('Failed to save codes:', e);
  }
}

function generateCode() {
  return 'CLAWDIA_' + crypto.randomBytes(8).toString('hex').toUpperCase();
}

async function sendEmail(email, code) {
  if (!process.env.SENDGRID_API_KEY) {
    console.log(`[DEMO] Would send email to ${email}: Download code: ${code}`);
    return true;
  }

  try {
    const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.SENDGRID_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [
          {
            to: [{ email }],
          },
        ],
        from: {
          email: 'downloads@openclawlocal.com',
          name: 'Clawdia',
        },
        subject: 'Your Clawdia Pro Download Code',
        html: `
          <h2>Welcome to Clawdia Pro!</h2>
          <p>Your subscription is confirmed. Use the code below to download:</p>
          <p><strong>Code: ${code}</strong></p>
          <p><strong>Download (Linux):</strong></p>
          <pre>curl https://releases.openclawlocal.com/api/download?code=${code} -o Clawdia && chmod +x Clawdia && ./Clawdia</pre>
          <p><strong>Or direct links:</strong></p>
          <ul>
            <li><a href="https://releases.openclawlocal.com/api/download?code=${code}&platform=dmg">macOS (.dmg)</a></li>
            <li><a href="https://releases.openclawlocal.com/api/download?code=${code}&platform=exe">Windows (.exe)</a></li>
          </ul>
          <p>Code expires in 7 days.</p>
        `,
      }),
    });

    if (!response.ok) {
      throw new Error(`SendGrid returned ${response.status}`);
    }

    return true;
  } catch (error) {
    console.error('SendGrid error:', error);
    throw error;
  }
}

function verifyStripeSignature(payload, signature) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.warn('STRIPE_WEBHOOK_SECRET not set, skipping verification');
    return true;
  }

  const hash = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  return `t=${Date.now()},v1=${hash}` === signature;
}

loadCodes();

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const signature = req.headers['stripe-signature'];
  const rawBody = JSON.stringify(req.body);

  // Verify signature (optional for development)
  if (process.env.NODE_ENV === 'production' && !verifyStripeSignature(rawBody, signature)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const event = req.body;

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;

      // Get customer email
      const email = session.customer_email || session.customer_details?.email;
      if (!email) {
        console.error('No email in session:', session);
        return res.status(400).json({ error: 'No email found' });
      }

      // Generate download code
      const code = generateCode();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

      downloadCodes[code] = {
        code,
        email,
        createdAt: new Date().toISOString(),
        expiresAt: expiresAt.toISOString(),
        downloads: 0,
        stripeSessionId: session.id,
      };

      saveCodes();

      // Send email
      try {
        await sendEmail(email, code);
      } catch (emailError) {
        console.error('Email send failed:', emailError);
        // Don't fail the webhook for email issues
      }

      console.log(`Created download code ${code} for ${email}`);
      return res.status(200).json({ received: true, code });
    }

    // Acknowledge other events
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error('Webhook error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
