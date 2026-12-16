import fs from "node:fs";
import path from "node:path";

const pyDir = path.resolve(import.meta.dirname, "../py");
const destFile = path.resolve(import.meta.dirname, "../js/extra-python-modules.js");

console.log("Packaging Python modules...");

const files = fs
    .globSync("**/*.py", { cwd: pyDir })
    .map((relPath) => relPath.replaceAll("\\", "/"))
    .sort();
let output = "";

for (const relPath of files) {
    const content = fs.readFileSync(path.join(pyDir, relPath), "utf8").replace(/\r\n?/g, "\n");
    const modulePath = `src/lib/${relPath}`;
    output += `Sk.builtinFiles.files['${modulePath}']=${JSON.stringify(content)};`;
}

fs.writeFileSync(destFile, output, "utf8");
console.log(`✅ Packaged ${files.length} Python files → ${path.relative(process.cwd(), destFile)}`);
