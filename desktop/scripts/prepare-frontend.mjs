import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '..');
const outDir = path.join(desktopRoot, 'renderer-dist');

const FORBIDDEN_PATTERNS = [
  /AIzaSy[0-9A-Za-z_-]{20,}/,
  /GEMINI_API_KEY\s*[:=]\s*["'][^"']+["']/,
  /-----BEGIN\s+PRIVATE\s+KEY-----/,
  /FIREBASE_PRIVATE_KEY\s*[:=]\s*["'][^"']+["']/,
];

function copyFileChecked(srcRel, destRel) {
  const srcPath = path.resolve(repoRoot, srcRel);
  const destPath = path.resolve(outDir, destRel);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`[prepare-frontend] Required asset missing: ${srcRel}`);
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(srcPath, destPath);
}

function copyDirChecked(srcRel, destRel) {
  const srcDir = path.resolve(repoRoot, srcRel);
  const destDir = path.resolve(outDir, destRel);
  if (!fs.existsSync(srcDir)) {
    throw new Error(`[prepare-frontend] Required directory missing: ${srcRel}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.env') || entry.name === '.DS_Store') {
      continue;
    }
    const nextSrc = path.join(srcRel, entry.name);
    const nextDest = path.join(destRel, entry.name);
    if (entry.isDirectory()) {
      copyDirChecked(nextSrc, nextDest);
    } else if (entry.isFile()) {
      copyFileChecked(nextSrc, nextDest);
    }
  }
}

function auditBundleForSecrets(dir) {
  let auditedFiles = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      auditedFiles += auditBundleForSecrets(fullPath);
      continue;
    }
    if (entry.name.startsWith('.env')) {
      throw new Error(`[prepare-frontend] Security violation: forbidden env file in bundle: ${fullPath}`);
    }
    if (/\.(html|js|mjs|json|css|webmanifest)$/i.test(entry.name)) {
      const content = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(content)) {
          throw new Error(
            `[prepare-frontend] Security violation: potential secret pattern matched in ${path.relative(outDir, fullPath)}`
          );
        }
      }
      auditedFiles += 1;
    }
  }
  return auditedFiles;
}

function main() {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  copyFileChecked('index.html', 'index.html');
  copyDirChecked('public/js', 'js');
  copyDirChecked('public/icons', 'icons');
  copyFileChecked('public/vendor-three.min.js', 'vendor-three.min.js');

  const optionalFiles = [
    ['public/manifest.webmanifest', 'manifest.webmanifest'],
    ['public/vofi-youtube-embed-diagnostic.html', 'vofi-youtube-embed-diagnostic.html'],
  ];
  for (const [srcRel, destRel] of optionalFiles) {
    if (fs.existsSync(path.resolve(repoRoot, srcRel))) {
      copyFileChecked(srcRel, destRel);
    }
  }

  const auditedFiles = auditBundleForSecrets(outDir);
  console.log(
    `[prepare-frontend] Packaged GDF production frontend into ${path.relative(repoRoot, outDir)} (${auditedFiles} text assets verified zero-secret).`
  );
}

main();
