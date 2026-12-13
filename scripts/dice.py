"""Dice score between a mask exported from MedSAM Slicer and a reference segmentation.

Run from the repo root:

    uv run --project backend python scripts/dice.py MASK REFERENCE
    uv run --project backend python scripts/dice.py MASK REFERENCE --labels 6
    uv run --project backend python scripts/dice.py MASK REFERENCE --csv results/dice.csv --note "1 include, 3 exclude"

MASK       the .nii.gz saved with Export in the app; every voxel > 0 counts as mask.
REFERENCE  the expert segmentation of the same scan, e.g. BraTS2021_00000_seg.nii.gz.

Without --labels the reference is read as BraTS (1 necrotic core, 2 oedema, 4 enhancing
tumour) and three regions are scored: whole tumour (1+2+4), tumour core (1+4) and
enhancing tumour (4). With --labels, the listed reference labels together are the object
(for example --labels 1 for white matter in a tissue map).

Both files are first turned to the same orientation (RAS, as the app's server does), so a
mask exported in the browser (stored as RAS) and a BraTS file (stored as L, P, S) line up.

Dice = 2 |mask AND reference| / (|mask| + |reference|); 1 is a perfect match, 0 no overlap.
"""

from __future__ import annotations

import argparse
import csv
import sys
from datetime import datetime
from pathlib import Path

import nibabel as nib
import numpy as np

BRATS_REGIONS = {
    "whole tumour": (1, 2, 4),
    "tumour core": (1, 4),
    "enhancing tumour": (4,),
}

# Two affines count as the same grid when they differ by less than this (mm).
AFFINE_TOLERANCE_MM = 1e-3


def load_ras(path: Path) -> tuple[np.ndarray, np.ndarray, float]:
    """Load a NIfTI file turned to RAS; returns (data, affine, voxel volume in mL)."""
    img = nib.as_closest_canonical(nib.load(str(path)))
    data = np.asanyarray(img.dataobj)
    if data.ndim == 4 and data.shape[3] == 1:
        data = data[..., 0]
    if data.ndim != 3:
        raise SystemExit(f"{path.name}: expected a 3D image, got shape {data.shape}")
    zooms = img.header.get_zooms()[:3]
    voxel_ml = float(np.prod(zooms)) / 1000.0
    return data, img.affine, voxel_ml


def dice(a: np.ndarray, b: np.ndarray) -> float | None:
    """Dice of two boolean arrays; None when both are empty (score undefined)."""
    size = int(a.sum()) + int(b.sum())
    if size == 0:
        return None
    return 2.0 * int(np.logical_and(a, b).sum()) / size


def slice_range(region: np.ndarray) -> str:
    """Axial slices (z) the region covers, as 'a–b (n slices)'."""
    zs = np.flatnonzero(region.any(axis=(0, 1)))
    if zs.size == 0:
        return "none"
    return f"{zs[0]}–{zs[-1]} ({zs.size} slices)"


def check_same_grid(mask_path, mask, mask_aff, ref_path, ref, ref_aff) -> None:
    if mask.shape != ref.shape:
        raise SystemExit(
            f"The grids differ: {mask_path.name} is {'×'.join(map(str, mask.shape))}, "
            f"{ref_path.name} is {'×'.join(map(str, ref.shape))}. "
            "Are they from the same scan?"
        )
    diff = float(np.abs(mask_aff - ref_aff).max())
    if diff > AFFINE_TOLERANCE_MM:
        raise SystemExit(
            f"Same size, but the two files sit at different positions in space "
            f"(affines differ by up to {diff:.3f} mm). Are they from the same scan?\n"
            f"mask affine:\n{np.round(mask_aff, 3)}\nreference affine:\n{np.round(ref_aff, 3)}"
        )


def parse_labels(text: str) -> tuple[int, ...]:
    try:
        labels = tuple(int(x) for x in text.split(",") if x.strip())
    except ValueError:
        raise argparse.ArgumentTypeError("use whole numbers separated by commas, e.g. 1,2,4")
    if not labels:
        raise argparse.ArgumentTypeError("give at least one label")
    return labels


def main(argv: list[str] | None = None) -> list[dict]:
    parser = argparse.ArgumentParser(
        description="Dice between a MedSAM Slicer mask and a reference segmentation."
    )
    parser.add_argument("mask", type=Path, help="mask exported from the app (.nii.gz)")
    parser.add_argument("reference", type=Path, help="reference segmentation (.nii.gz)")
    parser.add_argument(
        "--labels", type=parse_labels,
        help="reference labels that form the object, e.g. 1 or 1,2,4 (default: BraTS regions)",
    )
    parser.add_argument("--csv", type=Path, help="append the results to this CSV file")
    parser.add_argument("--note", default="", help="free text for the CSV, e.g. the clicks used")
    args = parser.parse_args(argv)

    for p in (args.mask, args.reference):
        if not p.exists():
            raise SystemExit(f"File not found: {p}")

    mask_data, mask_aff, voxel_ml = load_ras(args.mask)
    ref_data, ref_aff, _ = load_ras(args.reference)
    check_same_grid(args.mask, mask_data, mask_aff, args.reference, ref_data, ref_aff)

    mask = mask_data > 0
    ref_labels = np.round(ref_data).astype(np.int64)
    present = sorted(int(v) for v in np.unique(ref_labels) if v != 0)

    if args.labels:
        regions = {"labels " + "+".join(map(str, args.labels)): args.labels}
    else:
        unexpected = [v for v in present if v not in (1, 2, 4)]
        if unexpected:
            raise SystemExit(
                f"{args.reference.name} has labels {present}, not the BraTS labels 1, 2, 4. "
                "Say which labels form the object with --labels, e.g. --labels 1"
            )
        regions = BRATS_REGIONS

    print(f"Mask       {args.mask.name}: {mask.sum() * voxel_ml:.2f} mL, slices {slice_range(mask)}")
    print(f"Reference  {args.reference.name}: labels {present}")
    print()
    print(f"{'region':<20}{'Dice':>7}{'mask mL':>10}{'ref mL':>9}   reference slices")

    rows = []
    for name, labels in regions.items():
        region = np.isin(ref_labels, labels)
        score = dice(mask, region)
        score_text = "n/a" if score is None else f"{score:.3f}"
        ref_ml = region.sum() * voxel_ml
        print(f"{name:<20}{score_text:>7}{mask.sum() * voxel_ml:>10.2f}{ref_ml:>9.2f}   {slice_range(region)}")
        rows.append({
            "time": datetime.now().isoformat(timespec="seconds"),
            "mask": args.mask.name,
            "reference": args.reference.name,
            "region": name,
            "dice": "" if score is None else round(score, 4),
            "mask_ml": round(mask.sum() * voxel_ml, 3),
            "reference_ml": round(ref_ml, 3),
            "mask_slices": slice_range(mask),
            "reference_slices": slice_range(region),
            "note": args.note,
        })

    if not mask.any():
        print("\nThe mask is empty: was it exported after propagating?")

    if args.csv:
        args.csv.parent.mkdir(parents=True, exist_ok=True)
        new_file = not args.csv.exists()
        with args.csv.open("a", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=list(rows[0]))
            if new_file:
                writer.writeheader()
            writer.writerows(rows)
        print(f"\nAdded {len(rows)} row(s) to {args.csv}")

    return rows


if __name__ == "__main__":
    main(sys.argv[1:])
