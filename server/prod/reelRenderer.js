import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, writeFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { generateBlenderPythonScript } from '../../core/blender/blender_r09_4k_broadcast_reel_export_service.js';

const codecs = new Map([
  [
    'h264_broadcast',
    [
      'h264',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    ],
  ],
  [
    'h265_10bit',
    [
      'hevc',
      '-c:v',
      'libx265',
      '-pix_fmt',
      'yuv420p10le',
      '-x265-params',
      'pools=2:frame-threads=1',
      '-tag:v',
      'hvc1',
    ],
  ],
  [
    'prores_422_hq',
    [
      'prores',
      '-c:v',
      'prores_ks',
      '-profile:v',
      '3',
      '-pix_fmt',
      'yuv422p10le',
    ],
  ],
  [
    'dnxhd_hqx',
    [
      'dnxhd',
      '-c:v',
      'dnxhd',
      '-profile:v',
      'dnxhr_hqx',
      '-pix_fmt',
      'yuv422p10le',
    ],
  ],
]);

export async function inspectReel(path, plan, signal) {
  const { stdout } = await promisify(execFile)(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,width,height,nb_frames,avg_frame_rate',
      '-of',
      'json',
      path,
    ],
    { signal, timeout: 30000, maxBuffer: 16384 },
  );
  const stream = JSON.parse(stdout).streams?.[0];
  const [numerator, denominator] = String(stream?.avg_frame_rate)
    .split('/')
    .map(Number);
  if (
    !stream ||
    stream.width !== plan.width ||
    stream.height !== plan.height ||
    Number(stream.nb_frames) !== plan.totalFrames ||
    numerator / denominator !== plan.fps ||
    stream.codec_name !== codecs.get(plan.codec)?.[0]
  )
    throw Error('Invalid encoded reel');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal }))
    digest.update(chunk);
  return { bytes: (await stat(path)).size, sha256: digest.digest('hex') };
}

function completed(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0
        ? resolve()
        : reject(Error('Render subprocess exited with ' + code)),
    );
  });
}

// Only the operator chooses the scene and destination. Rendering one PNG at a
// time bounds disk use, with the encoder applying backpressure on fd 3.
export async function renderReel({
  record,
  scene,
  dir,
  upload,
  signal,
  progress,
  timeoutMs = 1800000,
}) {
  const { renderPlan: plan } = record.payload;
  const codec = codecs.get(plan.codec);
  if (!codec || !Number.isSafeInteger(plan.totalFrames) || plan.totalFrames < 1)
    throw Error('Invalid plan');
  const tmp = await mkdtemp(join(dir, '.render-'));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const env = {
    PATH: process.env.PATH,
    HOME: tmp,
    TMPDIR: tmp,
    LANG: 'C.UTF-8',
  };
  const path = join(tmp, 'reel.mov');
  const name = record.id + '-' + record.version + '.mov';
  const script =
    generateBlenderPythonScript({
      ...record,
      title: 'Broadcast',
      id: 'camera',
    }).split('if __name__')[0] +
    `
import os, shutil
scene=configure_broadcast_reel()
scene.render.image_settings.file_format='PNG'
scene.render.image_settings.color_depth='16'
scene.render.filepath=os.path.join(os.environ['TMPDIR'],'frame.png')
with os.fdopen(3,'wb') as out:
    for i in range(${plan.totalFrames}):
        scene.frame_set(i)
        bpy.ops.render.render(write_still=True)
        with open(scene.render.filepath,'rb') as frame:
            shutil.copyfileobj(frame,out)
        out.flush()
        print('REEL_FRAME',i+1,flush=True)
`;
  const children = [];
  try {
    await writeFile(join(tmp, 'render.py'), script, { mode: 0o600 });
    deadline.throwIfAborted();
    const encoder = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-f',
        'image2pipe',
        '-framerate',
        String(plan.fps),
        '-c:v',
        'png',
        '-i',
        'pipe:0',
        ...codec.slice(1),
        '-threads',
        '2',
        '-an',
        path,
      ],
      { cwd: tmp, env, stdio: ['pipe', 'ignore', 'ignore'] },
    );
    children.push(encoder);
    const blender = spawn(
      'blender',
      [
        '--background',
        '--factory-startup',
        '--disable-autoexec',
        scene,
        '--threads',
        '2',
        '--python-exit-code',
        '1',
        '--python',
        join(tmp, 'render.py'),
      ],
      { cwd: tmp, env, stdio: ['ignore', 'pipe', 'ignore', 'pipe'] },
    );
    children.push(blender);
    let partial = '';
    blender.stdout.setEncoding('utf8');
    blender.stdout.on('data', (chunk) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop().slice(-100);
      for (const line of lines)
        if (/^REEL_FRAME [0-9]+$/.test(line))
          progress(Number(line.split(' ')[1]));
    });
    const kill = () => {
      for (const child of children)
        if (child.exitCode === null) child.kill('SIGKILL');
    };
    deadline.addEventListener('abort', kill, { once: true });
    try {
      await Promise.all([
        completed(encoder),
        completed(blender),
        pipeline(blender.stdio[3], encoder.stdin, { signal: deadline }),
      ]);
    } finally {
      deadline.removeEventListener('abort', kill);
    }
    const artifact = await inspectReel(path, plan, deadline);
    if (upload) {
      const endpoint = new URL(upload);
      if (
        endpoint.protocol !== 'https:' ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash
      )
        throw Error('Invalid upload target');
      endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/' + name;
      const result = await fetch(endpoint, {
        method: 'PUT',
        body: createReadStream(path, { signal: deadline }),
        duplex: 'half',
        redirect: 'error',
        signal: deadline,
        headers: {
          'Content-Type': 'video/quicktime',
          'Content-Length': String(artifact.bytes),
        },
      });
      await result.body?.cancel();
      if (!result.ok) throw Error('Upload failed');
    }
    deadline.throwIfAborted();
    await rename(path, join(dir, name));
    return { ...artifact, name, uploaded: Boolean(upload) };
  } finally {
    for (const child of children)
      if (child.exitCode === null) child.kill('SIGKILL');
    await rm(tmp, { force: true, recursive: true });
  }
}
