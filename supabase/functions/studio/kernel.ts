// Python script run on Kaggle
export default String.raw`import json, os, subprocess, sys, requests
P = json.loads(r'''__PARAMS__''')
os.makedirs('/kaggle/working/job', exist_ok=True)
os.chdir('/kaggle/working/job')

def sh(c):
    print('+', c, flush=True)
    subprocess.run(c, shell=True, check=True)

def dl(url, path):
    r = requests.get(url, stream=True, timeout=900)
    r.raise_for_status()
    with open(path, 'wb') as f:
        for ch in r.iter_content(1 << 20):
            f.write(ch)

dl(P['input'], 'in.mp4')
dl(P['bg'], 'bg.jpg')

sh('pip install -q av pims')
import torch
model = torch.hub.load('PeterL1n/RobustVideoMatting', 'resnet50', trust_repo=True).cuda().eval()
convert = torch.hub.load('PeterL1n/RobustVideoMatting', 'converter', trust_repo=True)
convert(model, input_source='in.mp4', output_type='video',
        output_foreground='fgr.mp4', output_alpha='pha.mp4',
        output_video_mbps=12, seq_chunk=12, num_workers=1, progress=True)

# Size of the original video
probe = subprocess.run("ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 in.mp4",
                       shell=True, capture_output=True, text=True).stdout.strip().split(',')
W, H = int(probe[0]), int(probe[1])
blur = float(P.get('blur', 0))
bgf = f"[0:v]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H}" + (f",gblur=sigma={blur}" if blur > 0 else "") + "[bg]"
fc = f"{bgf};[2:v]format=gray[a];[1:v][a]alphamerge[fg];[bg][fg]overlay=shortest=1,format=yuv420p[v]"
sh(f'ffmpeg -y -loop 1 -i bg.jpg -i fgr.mp4 -i pha.mp4 -i in.mp4 -filter_complex "{fc}" '
   f'-map "[v]" -map 3:a? -c:v libx264 -crf 20 -preset veryfast -c:a copy -movflags +faststart out.mp4')

with open('out.mp4', 'rb') as f:
    r = requests.put(P['output'], data=f, headers={'Content-Type': 'video/mp4', 'x-upsert': 'true'}, timeout=900)
print('upload', r.status_code, r.text[:300], flush=True)
r.raise_for_status()
print('DONE', flush=True)`;
