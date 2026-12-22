---
title: SpaceMountain Wan I2V
emoji: 🎬
colorFrom: purple
colorTo: blue
sdk: gradio
sdk_version: 5.49.1
app_file: app.py
pinned: false
license: apache-2.0
suggested_hardware: zero-a10g
startup_duration_timeout: 1h
---

# SpaceMountain Wan 2.2 Image-to-Video (private)

Private ZeroGPU Space running `Wan-AI/Wan2.2-TI2V-5B-Diffusers` (Apache-2.0).
Endpoint `/generate_video`: image + motion prompt + seconds + seed -> MP4.
Called by ApolloStation Node 2 (`!vid`) with the owner's HF token.
Set visibility to **Private** and hardware to **ZeroGPU** in Settings.
