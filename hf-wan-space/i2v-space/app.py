"""SpaceMountain private Wan 2.2 image-to-video Space (ZeroGPU).

API endpoint: /generate_video  (image, prompt, duration_seconds, seed) -> MP4 path
Matches the ApolloStation !vid client contract so Node 2 can call this
private Space with MT's HF_TOKEN once it exists.
"""
import spaces  # MUST be first: ZeroGPU CUDA hijack before torch/gradio

import math
import os
import tempfile

import gradio as gr
import torch
from diffusers import AutoencoderKLWan, WanImageToVideoPipeline
from diffusers.utils import export_to_video
from PIL import Image

MODEL_ID = os.environ.get("WAN_I2V_MODEL", "Wan-AI/Wan2.2-TI2V-5B-Diffusers")
FPS = 24
MAX_AREA = 832 * 480  # 480p class: keeps a clip inside free ZeroGPU quota

# Module-scope load (ZeroGPU requirement): weights resident, GPU attached per call.
_vae = AutoencoderKLWan.from_pretrained(MODEL_ID, subfolder="vae", torch_dtype=torch.float32)
pipe = WanImageToVideoPipeline.from_pretrained(MODEL_ID, vae=_vae, torch_dtype=torch.bfloat16)
pipe.to("cuda")


def _fit(image: Image.Image) -> Image.Image:
    mod = 16
    try:
        mod = pipe.vae_scale_factor_spatial * pipe.transformer.config.patch_size[1]
    except Exception:
        pass
    aspect = image.width / max(1, image.height)
    width = max(mod, round(math.sqrt(MAX_AREA * aspect)) // mod * mod)
    height = max(mod, round(math.sqrt(MAX_AREA / aspect)) // mod * mod)
    return image.convert("RGB").resize((width, height))


@spaces.GPU(duration=120)
def generate_video(image, prompt, duration_seconds=3, seed=42):
    if image is None:
        raise gr.Error("Upload a starting image first.")
    prompt = (prompt or "").strip() or "natural smooth motion, cinematic"
    seconds = min(5, max(2, int(duration_seconds or 3)))
    num_frames = seconds * FPS + 1  # Wan wants 4n+1; 49/73/97/121 at 24fps
    img = _fit(image if isinstance(image, Image.Image) else Image.open(image))
    generator = torch.Generator(device="cuda").manual_seed(int(seed or 42))
    frames = pipe(
        image=img,
        prompt=prompt,
        negative_prompt="blurry, distorted, deformed, watermark, text, low quality",
        height=img.height,
        width=img.width,
        num_frames=num_frames,
        guidance_scale=5.0,
        num_inference_steps=24,
        generator=generator,
    ).frames[0]
    out = tempfile.NamedTemporaryFile(suffix=".mp4", delete=False).name
    export_to_video(frames, out, fps=FPS)
    return out


with gr.Blocks(title="SpaceMountain Wan I2V (private)") as demo:
    gr.Markdown("# SpaceMountain Wan 2.2 Image-to-Video\nPrivate ZeroGPU Space. ~3s 480p clips.")
    with gr.Row():
        image_in = gr.Image(type="pil", label="Starting image")
        video_out = gr.Video(label="Generated clip")
    prompt_in = gr.Textbox(label="Motion prompt", placeholder="she turns and smiles, hair moving in the wind")
    with gr.Row():
        duration_in = gr.Slider(2, 5, value=3, step=1, label="Seconds")
        seed_in = gr.Number(value=42, precision=0, label="Seed")
    btn = gr.Button("Generate", variant="primary")
    btn.click(
        fn=generate_video,
        inputs=[image_in, prompt_in, duration_in, seed_in],
        outputs=video_out,
        api_name="generate_video",
    )

if __name__ == "__main__":
    demo.queue(max_size=4).launch()
