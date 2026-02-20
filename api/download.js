/**
 * /api/download.js
 * Download proxy endpoint with code validation
 */

import fs from 'fs';
import path from 'path';
import https from 'https';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// In-memory store for MVP (persists across requests in serverless)
let downloadCodes = {};

// Try to load from file on startup
function loadCodes() {
  try {
    const codesPath = path.join(__dirname, '../.downloads.json');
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
    const codesPath = path.join(__dirname, '../.downloads.json');
    fs.writeFileSync(codesPath, JSON.stringify(downloadCodes, null, 2));
  } catch (e) {
    console.error('Failed to save codes:', e);
  }
}

loadCodes();

function validateCode(code) {
  const entry = downloadCodes[code];
  if (!entry) return null;
  
  if (new Date(entry.expiresAt) < new Date()) {
    delete downloadCodes[code];
    saveCodes();
    return null;
  }
  
  return entry;
}

async function fetchGitHubRelease(filename) {
  return new Promise((resolve, reject) => {
    const url = `https://api.github.com/repos/chillysbabybackribs/Clawdia/releases/download/v1.2.6/${filename}`;
    
    const headers = {
      'User-Agent': 'Clawdia-Download-Proxy',
    };

    // Add GitHub token if available
    if (process.env.GITHUB_TOKEN) {
      headers.Authorization = `token ${process.env.GITHUB_TOKEN}`;
    }

    https.get(url, { headers }, (res) => {
      if (res.statusCode !== 200) {
        return reject(new Error(`GitHub returned ${res.statusCode}`));
      }
      resolve(res);
    }).on('error', reject);
  });
}

export default async function handler(req, res) {
  // Only allow GET
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { code, platform } = req.query;

  if (!code) {
    return res.status(400).json({ error: 'Missing code parameter' });
  }

  // Validate code
  const entry = validateCode(code);
  if (!entry) {
    return res.status(401).json({ error: 'Invalid or expired download code' });
  }

  // Determine filename based on platform or default to AppImage
  let filename = 'Clawdia.AppImage';
  const ua = req.headers['user-agent'] || '';
  
  if (platform === 'dmg' || ua.toLowerCase().includes('mac')) {
    filename = 'Clawdia.dmg';
  } else if (platform === 'exe' || ua.toLowerCase().includes('win')) {
    filename = 'Clawdia-setup.exe';
  }

  try {
    // Fetch from GitHub
    const githubRes = await fetchGitHubRelease(filename);

    // Set response headers
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-cache');

    // Log download
    downloadCodes[code].downloads = (downloadCodes[code].downloads || 0) + 1;
    downloadCodes[code].lastDownload = new Date().toISOString();
    saveCodes();

    // Stream the file
    githubRes.pipe(res);
  } catch (error) {
    console.error('Download error:', error);
    res.status(500).json({ error: 'Failed to fetch release' });
  }
}
