"""Predict roof likelihood on 20 cm RGB mesh imagery with the IGN FLAIR U-Net."""
from pathlib import Path
import argparse
import hashlib

import cv2
import numpy as np
import segmentation_models_pytorch as smp
import torch


def predict(work, weights):
    if hashlib.sha256(weights.read_bytes()).hexdigest() != "b7900cb1cf34f137c2f86a002dc99bca402d5a0139f8ad6253589ece416a511f":
        raise ValueError("Expected IGNF/FLAIR-INC_rgb_12cl_resnet34-unet weights")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    state = torch.load(weights, map_location="cpu", weights_only=True)
    net = smp.Unet(encoder_name="resnet34", encoder_weights=None, in_channels=3, classes=19)
    prefix = "model.seg_model."
    net.load_state_dict({k[len(prefix):]: v for k, v in state.items() if k.startswith(prefix)})
    net.to(device).eval()
    rgb = cv2.imdecode(np.fromfile(work/"ortho.png", np.uint8), cv2.IMREAD_COLOR)[:, :, ::-1]
    h, w = rgb.shape[:2]
    pad, stride = 64, 384
    tiles = np.pad(rgb, ((pad, pad+stride), (pad, pad+stride), (0, 0)), mode="reflect")
    result = np.zeros((h, w), np.uint8)
    mean = torch.tensor([105.08, 110.87, 101.82], device=device)[:, None, None]
    std = torch.tensor([52.17, 45.38, 44.0], device=device)[:, None, None]
    with torch.inference_mode():
        for y in range(0, h, stride):
            for x in range(0, w, stride):
                tile = torch.from_numpy(tiles[y:y+512, x:x+512].copy()).to(device).permute(2, 0, 1)
                prob = net(((tile-mean)/std)[None]).softmax(1)[0, 0]
                rows, cols = min(stride, h-y), min(stride, w-x)
                result[y:y+rows, x:x+cols] = (255*prob[pad:pad+rows, pad:pad+cols]).round().byte().cpu().numpy()
    cv2.imencode(".png", result)[1].tofile(work/"roof-probability.png")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    parser.add_argument("weights", type=Path)
    args = parser.parse_args()
    predict(args.work, args.weights)
