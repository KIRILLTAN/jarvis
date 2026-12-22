// Live PC load: memory, CPU, disks and the heaviest processes, read locally (no network).
const { runPowerShell } = require('./tools');

const PS = `
$os = Get-CimInstance Win32_OperatingSystem
$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
$top = Get-Process | Group-Object ProcessName | ForEach-Object {
  [pscustomobject]@{ name = $_.Name; mb = [math]::Round(($_.Group | Measure-Object WorkingSet64 -Sum).Sum / 1MB) }
} | Sort-Object mb -Descending | Select-Object -First 6
$disks = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object {
  [pscustomobject]@{ name = $_.DeviceID; totalGb = [math]::Round($_.Size / 1GB); freeGb = [math]::Round($_.FreeSpace / 1GB) }
}
[pscustomobject]@{
  totalMb = [math]::Round($os.TotalVisibleMemorySize / 1KB)
  freeMb = [math]::Round($os.FreePhysicalMemory / 1KB)
  cpu = [math]::Round($cpu)
  top = @($top)
  disks = @($disks)
} | ConvertTo-Json -Depth 4 -Compress`;

async function read() {
  const r = await runPowerShell(PS, 30000);
  const d = JSON.parse(r.stdout);
  d.usedMb = d.totalMb - d.freeMb;
  d.usedPct = Math.round((d.usedMb / d.totalMb) * 100);
  return d;
}

const gb = (mb) => (mb / 1024).toFixed(1).replace('.', ',');
const nice = (n) => ({ chrome: 'Chrome', msedge: 'Edge', firefox: 'Firefox', yandex: 'Яндекс Браузер', discord: 'Discord', steam: 'Steam', steamwebhelper: 'Steam', claude: 'Claude', jarvis: 'Джарвис', telegram: 'Telegram', code: 'VS Code', explorer: 'Проводник', obs64: 'OBS', 'memory compression': 'Сжатие памяти Windows' }[String(n).toLowerCase()] || n);

// Short spoken answer + a details panel.
function describe(d) {
  const t = d.top.filter((p) => !/^(idle|system)$/i.test(p.name));
  const first = t[0];
  let level = '';
  if (d.usedPct >= 90) level = ' Памяти почти не осталось, стоит закрыть что-нибудь тяжёлое.';
  else if (d.usedPct >= 80) level = ' Нагрузка высокая.';
  else level = ' Запас есть.';
  const text = `Занято ${gb(d.usedMb)} из ${gb(d.totalMb)} ГБ оперативной памяти, это ${d.usedPct} %, сэр.${first ? ` Больше всего ест ${nice(first.name)}: ${gb(first.mb)} ГБ.` : ''}${level}`;
  const rows = t.map((p) => `| ${nice(p.name)} | ${gb(p.mb)} ГБ |`).join('\n');
  const disks = (d.disks || []).map((x) => `| ${x.name} | свободно ${x.freeGb} из ${x.totalGb} ГБ |`).join('\n');
  const markdown = `**Память:** ${gb(d.usedMb)} / ${gb(d.totalMb)} ГБ (${d.usedPct} %), свободно ${gb(d.freeMb)} ГБ\n\n**Процессор:** загружен на ${d.cpu} %\n\n### Больше всего памяти\n| Программа | Память |\n|---|---|\n${rows}\n\n### Диски\n| Диск | Место |\n|---|---|\n${disks}`;
  return { text, markdown };
}

// Plain-text summary fed back to the brain after @@sysinfo.
function summary(d) {
  return `RAM: used ${gb(d.usedMb)} of ${gb(d.totalMb)} GB (${d.usedPct}%), free ${gb(d.freeMb)} GB. CPU load: ${d.cpu}%. ` +
    `Top memory: ${d.top.map((p) => `${nice(p.name)} ${gb(p.mb)} GB`).join(', ')}. ` +
    `Disks: ${(d.disks || []).map((x) => `${x.name} free ${x.freeGb}/${x.totalGb} GB`).join(', ')}.`;
}

// "сколько памяти занято", "сколько оперативки свободно", "как загружен комп"
const RAM_RE = /(памят|озу|оперативк|\bram\b|загруж[а-яё]* (комп|пк|систем)|нагрузк[а-яё]* (на )?(комп|пк|систем))/i;
const ASK_RE = /(сколько|занят|использ|свободн|загруж|нагрузк|осталось|хватает|состояни)/i;
const NOT_RE = /(стоит|цен[аы]|купить|ddr|видеопамят|памятник|запомни|помнишь|память о|в памят|айфон|iphone|телефон|смартфон|консол|приставк|playstation|ps5|xbox|флешк|нужно|надо|требу|рекоменд|минимальн)/i;
const isQuestion = (text) => RAM_RE.test(text) && ASK_RE.test(text) && !NOT_RE.test(text) && String(text).length < 140;

module.exports = { read, describe, summary, isQuestion };
