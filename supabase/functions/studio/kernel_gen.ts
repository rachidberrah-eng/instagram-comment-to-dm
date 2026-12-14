// Python script run on Kaggle (Wan 2.1 text-to-video)
export default String.raw`import json, os, subprocess, requests
P = json.loads(r'''__PARAMS__''')
os.makedirs('/kaggle/working/job', exist_ok=True)
os.chdir('/kaggle/working/job')

def sh(c):
    print('+', c, flush=True)
    subprocess.run(c, shell=True, check=True)

sh('pip install -q -U diffusers transformers accelerate ftfy imageio imageio-ffmpeg')
import torch
from diffusers import AutoencoderKLWan, WanPipeline
from diffusers.utils import export_to_video

mid = 'Wan-AI/Wan2.1-T2V-1.3B-Diffusers'
dt = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
print('GPU', torch.cuda.get_device_name(0), 'dtype', dt, flush=True)
vae = AutoencoderKLWan.from_pretrained(mid, subfolder='vae', torch_dtype=torch.float32)
pipe = WanPipeline.from_pretrained(mid, vae=vae, torch_dtype=dt)
pipe.enable_model_cpu_offload()

W, H = (480, 832) if P.get('vertical', True) else (832, 480)
neg = 'blurry, low quality, distorted, deformed, text, watermark, subtitles, static, worst quality'
frames = pipe(prompt=P['prompt'], negative_prompt=neg, height=H, width=W,
              num_frames=int(P.get('frames', 49)), guidance_scale=5.0,
              num_inference_steps=int(P.get('steps', 30))).frames[0]
export_to_video(frames, 'raw.mp4', fps=16)
sh('ffmpeg -y -i raw.mp4 -c:v libx264 -crf 18 -preset veryfast -pix_fmt yuv420p -movflags +faststart out.mp4')

with open('out.mp4', 'rb') as f:
    r = requests.put(P['output'], data=f, headers={'Content-Type': 'video/mp4', 'x-upsert': 'true'}, timeout=900)
print('upload', r.status_code, r.text[:300], flush=True)
r.raise_for_status()
print('DONE', flush=True)`;
