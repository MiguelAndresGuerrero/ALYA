const fs = require('fs');
const path = require('path');

const files = ['status.html', 'chat.html', 'settings.html', 'setup.html'];

for (const file of files) {
  const src = path.join(__dirname, '..', 'src', file);
  const dest = path.join(__dirname, '..', 'out', file);
  fs.copyFileSync(src, dest);
  console.log(`Copiado: ${file} -> out/${file}`);
}