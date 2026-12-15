import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDefaultProfile } from "../custom/particles/particleTypes";
import { LabelPose, LabelRig } from "../render/player/LabelPose";
import {
    placeLocalPoints,
    resolveParticleEmitters,
    sampleEmitterWorldPoints,
    type EmitterPlacement,
    type ResolvedParticleEmitter,
} from "../render/particles/ParticleEmitterSampler";
import { Model } from "../rs/model/Model";
import { ModelData } from "../rs/model/ModelData";
import { SeqTransformType } from "../rs/model/seq/SeqTransformType";

const here = dirname(fileURLToPath(import.meta.url));

function modelData(vertices: number[][], faces: number[][], skins?: number[]): ModelData {
    const md = new ModelData();
    md.verticesCount = vertices.length;
    md.usedVertexCount = vertices.length;
    md.verticesX = Int32Array.from(vertices.map((v) => v[0]));
    md.verticesY = Int32Array.from(vertices.map((v) => v[1]));
    md.verticesZ = Int32Array.from(vertices.map((v) => v[2]));
    if (skins) md.vertexSkins = Int32Array.from(skins);
    md.faceCount = faces.length;
    md.indices1 = Int32Array.from(faces.map((f) => f[0]));
    md.indices2 = Int32Array.from(faces.map((f) => f[1]));
    md.indices3 = Int32Array.from(faces.map((f) => f[2]));
    md.faceColors = new Uint16Array(faces.length).fill(100);
    md.textureFaceCount = 0;
    md.priority = 0;
    return md;
}

// --- ModelData.merge vertexMapsOut ---------------------------------------------------------------
{
    // B shares two vertex positions with A, and has one vertex no face uses.
    const a = modelData([[0, 0, 0], [10, 0, 0], [0, 10, 0]], [[0, 1, 2]], [1, 1, 2]);
    const b = modelData([[10, 0, 0], [20, 0, 0], [0, 10, 0], [99, 99, 99]], [[0, 1, 2]], [5, 3, 5, 3]);

    const plain = ModelData.merge([a, b], 2, [b, a]);
    const maps = new Map<ModelData, Int32Array>();
    const mapped = ModelData.merge([a, b], 2, [b, a], maps);

    // Identical merge with and without the maps.
    for (const key of ["verticesX", "verticesY", "verticesZ", "vertexSkins", "indices1", "indices2", "indices3"] as const) {
        assert.deepEqual(Array.from(mapped[key]!), Array.from(plain[key]!), `${key} unchanged by vertexMapsOut`);
    }
    assert.equal(mapped.verticesCount, plain.verticesCount);
    assert.equal(mapped.verticesCount, 4, "two shared positions are deduplicated");

    const mapA = maps.get(a)!;
    const mapB = maps.get(b)!;
    assert.ok(mapA && mapB, "one map per source model");
    // B claims first (vertexOrder), so B's vertices are 0, 1, 2 and A's (10,0,0)/(0,10,0) reuse them.
    assert.deepEqual(Array.from(mapB), [0, 1, 2, -1], "unused vertex maps to -1");
    assert.deepEqual(Array.from(mapA), [3, 0, 2], "A's deduplicated vertices map to B's merged ones");
    for (const [src, map] of [[a, mapA], [b, mapB]] as const) {
        for (let v = 0; v < map.length; v++) {
            if (map[v] < 0) continue;
            assert.equal(mapped.verticesX[map[v]], src.verticesX[v]);
            assert.equal(mapped.verticesY[map[v]], src.verticesY[v]);
            assert.equal(mapped.verticesZ[map[v]], src.verticesZ[v]);
        }
    }
    // Face indices agree with the maps.
    assert.equal(mapped.indices1[0], mapA[0]);
    assert.equal(mapped.indices2[1], mapB[1]);

    // Emitters resolve to deduplicated, in-range merged indices with their labels.
    const profile = createDefaultProfile({
        id: "glow",
        emitters: [
            { modelId: 222, vertexIndices: [0, 2, 3, 0, 50, -1] },
            { modelId: 111, vertexIndices: [1] },
        ],
    });
    const resolved = resolveParticleEmitters(
        mapped,
        [
            { model: a, itemId: 7, modelId: 111 },
            { model: b, itemId: 7, modelId: 222 },
        ],
        maps,
        (itemId) => (itemId === 7 ? [profile] : []),
    )!;
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].itemId, 7);
    assert.equal(resolved[0].profileId, "glow");
    // B[0] -> 0, B[2] -> 2, B[3] unused, dup/out-of-range dropped, A[1] -> 0 (already seen).
    assert.deepEqual(Array.from(resolved[0].mergedVertexIndices), [0, 2]);
    assert.deepEqual(Array.from(resolved[0].vertexLabels), [5, 5]);
}

// --- CPU-animated model vs LabelPose matrices: identical world points -----------------------------
function restModel(): Model {
    const m = new Model();
    const verts = [[30, -100, 10], [-20, -140, 5], [12, -60, -40], [0, -10, 25], [64, -200, 64]];
    m.verticesCount = m.usedVertexCount = verts.length;
    m.verticesX = Int32Array.from(verts.map((v) => v[0]));
    m.verticesY = Int32Array.from(verts.map((v) => v[1]));
    m.verticesZ = Int32Array.from(verts.map((v) => v[2]));
    m.vertexLabels = [Int32Array.from([0, 1]), Int32Array.from([2]), Int32Array.from([3])];
    m.faceLabels = [];
    m.faceCount = 0;
    m.faceAlphas = new Int8Array(0);
    return m;
}

{
    const rest = restModel();
    const rig = LabelRig.of(rest)!;
    assert.ok(rig);
    const cpu = Model.copyAnimated(rest, false, true, true);
    const pose = new LabelPose(rig);
    pose.enableFractionalAnimation();
    const steps: [SeqTransformType, number[], number, number, number][] = [
        [SeqTransformType.ORIGIN, [0], 0, 0, 0],
        [SeqTransformType.ROTATE, [0], 20, 70, 5],
        [SeqTransformType.TRANSLATE, [1], 12, -8, 30],
        [SeqTransformType.ORIGIN, [1, 2], 0, 0, 0],
        [SeqTransformType.ROTATE, [2], 200, 0, 40],
    ];
    for (const [type, labels, x, y, z] of steps) {
        cpu.transform0(type, labels, x, y, z, false);
        pose.transform0(type, labels, x, y, z);
    }
    assert.equal(pose.needsCpu, false);
    const matrices = pose.finish(0, 0);

    // Vertex 4 has no label: both paths leave it at rest.
    const indices = Int32Array.from([0, 1, 2, 3, 4]);
    const labels = Int16Array.from([0, 0, 1, 2, -1]);
    const emitter: ResolvedParticleEmitter = {
        itemId: 1,
        profileId: "p",
        profile: createDefaultProfile({ id: "p" }),
        mergedVertexIndices: indices,
        vertexLabels: labels,
    };
    const placement: EmitterPlacement = {
        x: 3200 * 128 + 64,
        z: 3200 * 128 + 64,
        rotation: 1234,
        groundY: -1.5,
        modelYOffset: 3,
        elevation: 0,
    };
    const fromCpu = new Float32Array(15);
    const fromGpu = new Float32Array(15);
    assert.equal(sampleEmitterWorldPoints(emitter, rest, cpu, undefined, placement, fromCpu), 5);
    assert.equal(sampleEmitterWorldPoints(emitter, rest, undefined, matrices, placement, fromGpu), 5);
    for (let i = 0; i < 15; i++) {
        assert.ok(Math.abs(fromCpu[i] - fromGpu[i]) < 1e-3, `point component ${i}: cpu ${fromCpu[i]} gpu ${fromGpu[i]}`);
    }
    // The poses actually moved something.
    assert.notEqual(cpu.verticesX[0], rest.verticesX[0]);
}

// --- Rotation sign and placement match player.vert.glsl --------------------------------------------
{
    const glsl = readFileSync(join(here, "../render/shaders/player.vert.glsl"), "utf8").replace(/\s+/g, "");
    assert.ok(
        glsl.includes("mat4(cos(angle),0,sin(angle),0,0,1.0,0,0,-sin(angle),0,cos(angle),0,0,0,0,1)"),
        "player.vert.glsl rotationY layout",
    );
    assert.ok(glsl.includes("vec4(vertex.pos,1.0)*rotationY(float(playerInfo.rotation)*RS_TO_RADIANS)"), "row-vector multiply");
    assert.ok(glsl.includes("localPos.y+=u_modelYOffset;localPos.y-=playerInfo.elevation;"), "y offset then elevation");

    // GLSL: mat4 is column-major; v * M takes dot(v, column_j). Columns from the constructor above.
    const glslRotate = (x: number, z: number, angle: number): [number, number] => {
        const c = Math.cos(angle), s = Math.sin(angle);
        const col0 = [c, 0, s, 0];
        const col2 = [-s, 0, c, 0];
        return [x * col0[0] + z * col0[2], x * col2[0] + z * col2[2]];
    };
    const local = Float32Array.from([100, -50, 30]);
    const out = new Float32Array(3);
    for (const rotation of [0, 256, 512, 1024, 1536, 1999]) {
        const placement: EmitterPlacement = { x: 6400, z: 12800, rotation, groundY: -0.25, modelYOffset: 3, elevation: 2 };
        placeLocalPoints(local, 1, placement, out);
        const [rx, rz] = glslRotate(100, 30, (rotation * Math.PI * 2) / 2048);
        assert.ok(Math.abs(out[0] - (6400 + rx) / 128) < 1e-5, `x at rotation ${rotation}`);
        assert.ok(Math.abs(out[2] - (12800 + rz) / 128) < 1e-5, `z at rotation ${rotation}`);
        assert.ok(Math.abs(out[1] - (-0.25 + (-50 + 3 - 2) / 128)) < 1e-5, `y at rotation ${rotation}`);
    }
    // Quarter turn (512): +X maps to -Z, as the shader's matrix gives.
    placeLocalPoints(Float32Array.from([128, 0, 0]), 1, { x: 0, z: 0, rotation: 512, groundY: 0, modelYOffset: 0, elevation: 0 }, out);
    assert.ok(Math.abs(out[0]) < 1e-6 && Math.abs(out[2] + 1) < 1e-6, "rotation 512 sends +x to -z");

    // The WebGPU actor shader applies the same row-vector rotation.
    const wgsl = readFileSync(join(here, "../render/webgpu/shaders/actor.wgsl.ts"), "utf8");
    const flat = wgsl.replace(/\s+/g, "");
    assert.ok(flat.includes("returnvec4<f32>(dot(v,m[0]),dot(v,m[1]),dot(v,m[2]),dot(v,m[3]));"), "glslRowMul = row vector");
    assert.ok(flat.includes("vec4<f32>(c,0.0,s,0.0),vec4<f32>(0.0,1.0,0.0,0.0),vec4<f32>(-s,0.0,c,0.0)"), "WGSL rotationY");
    assert.ok(flat.includes("rotationY(f32(actorRotation)*RS_TO_RADIANS),)+vec4<f32>(info.tilePos.x,0.0,info.tilePos.y,0.0)"), "WGSL placement");
}

console.log("particle-emitter-wiring: ok");
