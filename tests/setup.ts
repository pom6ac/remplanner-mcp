// Глобальный setup тестового раннера (ревью v0.1.1-r2 R2-1): подключается через
// --import в скриптах npm test / npm run test:contract / npm run test:live, поэтому
// исполняется в каждом тестовом процессе ДО импорта тестов и src/config.ts.
// Перенаправляет каталог состояния (~/.remplanner-mcp) во временный: тесты не имеют
// права писать в настоящий домашний каталог (EPERM в песочнице, замусоривание
// backups пользователя). Флаг REMPLANNER_TEST вместе с NODE_TEST_CONTEXT включает
// guard в src/config.ts: тестовый процесс с реальным ~/.remplanner-mcp падает сразу.
// Ревью 479 (этап 481): fail-closed гард каталога состояния — в src/config.ts
// (guardStateHome): тестовый процесс с настоящим ~/.remplanner-mcp или каталогом
// вне временного каталога ОС падает сразу при импорте конфигурации.
// Ревью 482 (этап 483, блокер изоляции): свежий mkdtemp-каталог создаётся ВСЕГДА,
// а унаследованный REMPLANNER_HOME игнорируется (при наличии — тихо перекрывается):
// тестовый процесс в принципе не может унаследовать каталог состояния снаружи.
// HOME тоже перенаправляется: os.homedir() в тестовом процессе указывает в тот же
// временный каталог.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const freshHome = mkdtempSync(join(tmpdir(), "remplanner-test-home-"));
process.env["REMPLANNER_HOME"] = freshHome;
process.env["HOME"] = freshHome;
process.env["REMPLANNER_TEST"] = "1";
