"""SpaceMountain private Wan 2.2 image-to-video + RealVisXL image Space (ZeroGPU).

API endpoint: /generate_video  (image, prompt, duration_seconds, seed) -> MP4 path
Matches the ApolloStation !vid client contract so Node 2 can call this
private Space with MT's HF_TOKEN once it exists.
"""
import spaces  # MUST be first: ZeroGPU CUDA hijack before torch/gradio

import math
import os
import tempfile
import traceback

import ftfy  # diffusers Wan prompt_clean() calls ftfy.fix_text unconditionally;
# without it every generate raises NameError: name 'ftfy' is not defined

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
# TI2V-5B checkpoint is WanPipeline/expand_timesteps in model_index.json;
# I2V conditioning needs it explicit here (image_encoder stays None).
_expand = "TI2V" in MODEL_ID.upper()
pipe = WanImageToVideoPipeline.from_pretrained(
    MODEL_ID, vae=_vae, torch_dtype=torch.bfloat16, expand_timesteps=_expand
)
pipe.to("cuda")
print(f"[spacemountain-i2v] ftfy={ftfy.__version__} expand_timesteps={_expand} "
      f"pipe={type(pipe).__name__} model={MODEL_ID}", flush=True)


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
    try:
        return _generate_video(image, prompt, duration_seconds, seed)
    except gr.Error:
        raise
    except Exception as exc:  # surface real detail to the API client
        traceback.print_exc()
        raise gr.Error(f"generate_video failed: {type(exc).__name__}: {exc}") from exc


def _generate_video(image, prompt, duration_seconds=3, seed=42):
    print("[spacemountain-i2v] generate_video start", flush=True)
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


# --- Adult stills lane: RealVisXL V5 photoreal (lazy-loaded so the
# Wan build/boot stays lean; first image call downloads the weights).
_IMG_PIPE = None
IMG_MODEL_ID = os.environ.get("ADULT_IMG_MODEL", "SG161222/RealVisXL_V5.0")


@spaces.GPU(duration=90)
def generate_image(prompt, negative_prompt="", width=832, height=1216, seed=42):
    try:
        return _generate_image(prompt, negative_prompt, width, height, seed)
    except gr.Error:
        raise
    except Exception as exc:
        traceback.print_exc()
        raise gr.Error(f"generate_image failed: {type(exc).__name__}: {exc}") from exc


def _generate_image(prompt, negative_prompt="", width=832, height=1216, seed=42):
    global _IMG_PIPE
    from diffusers import StableDiffusionXLPipeline

    if _IMG_PIPE is None:
        _IMG_PIPE = StableDiffusionXLPipeline.from_pretrained(
            IMG_MODEL_ID, torch_dtype=torch.float16, variant="fp16",
            safety_checker=None, requires_safety_checker=False,
        ).to("cuda")
    prompt = (prompt or "").strip() or "photorealistic portrait of an adult woman"
    generator = torch.Generator(device="cuda").manual_seed(int(seed or 42))
    image = _IMG_PIPE(
        prompt=prompt,
        negative_prompt=(negative_prompt or "").strip() or None,
        width=min(1024, max(512, int(width or 832))),
        height=min(1344, max(512, int(height or 1216))),
        num_inference_steps=30,
        guidance_scale=6.0,
        generator=generator,
    ).images[0]
    out = tempfile.NamedTemporaryFile(suffix=".png", delete=False).name
    image.save(out)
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
    gr.Markdown("## Private image lane (RealVisXL)")
    img_prompt = gr.Textbox(label="Image prompt")
    img_negative = gr.Textbox(label="Negative prompt")
    with gr.Row():
        img_width = gr.Number(value=832, precision=0, label="Width")
        img_height = gr.Number(value=1216, precision=0, label="Height")
        img_seed = gr.Number(value=42, precision=0, label="Seed")
    img_out = gr.Image(label="Generated image")
    gr.Button("Generate image").click(
        fn=generate_image,
        inputs=[img_prompt, img_negative, img_width, img_height, img_seed],
        outputs=img_out,
        api_name="generate_image",
    )

if __name__ == "__main__":
    demo.queue(max_size=4).launch(show_error=True)
