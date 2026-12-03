import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

type Image = { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; base64: string };
const imageExtension = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const operations = {
  extractRequirements: 'Extract the requirements in the supplied document text.',
  draftRequirement: 'Draft one structured requirement from the supplied description.',
  evaluatePhoto: 'Evaluate the attached evidence against the supplied criteria.',
};

export async function runQuestControlInference(
  home: string,
  input: { operation: keyof typeof operations; prompt: string; model: string; reasoning?: string; image?: Image; images?: Image[] },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), 'questcontrol-inference-'));
  try {
    const outputFile = path.join(cwd, 'result.json');
    const args = [
      'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
      '--sandbox', 'read-only', '--model', input.model,
      '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
      '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'apps', '--disable', 'enable_mcp_apps',
      '--output-last-message', outputFile,
    ];
    if (input.reasoning) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(input.reasoning));
    const images = input.images ?? (input.image ? [input.image] : []);
    for (const [index, image] of images.entries()) {
      const basename = images.length === 1 ? 'evidence' : `evidence-${index + 1}`;
      const filename = path.join(cwd, basename + imageExtension[image.mimeType]);
      await writeFile(filename, Buffer.from(image.base64, 'base64'), { mode: 0o600 });
      args.push('--image', filename);
    }
    args.push('-');
    await new Promise<void>((resolve, reject) => {
      const child = execFile(process.env.CODEX_BIN || 'codex', args, {
        cwd, signal, timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
        env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: path.join(home, '.codex'), LANG: 'C.UTF-8' },
      }, error => error ? reject(new Error('Codex inference failed')) : resolve());
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(operations[input.operation] + '\n\n' + input.prompt);
    });
    const output = (await readFile(outputFile, 'utf8')).trim();
    const result: unknown = JSON.parse(output.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid inference result');
    return result;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
