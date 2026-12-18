// SPDX-License-Identifier: GPL-2.0-or-later
// Compare the fast path with the original optimizer using the same libraries
// linked into the browser. No browser, disc or external shader tools needed.
#include "../platform/spirv-debug.h"

#ifdef NDEBUG
#error "The shader differential requires assertions"
#endif
#include <cassert>
#include <glslang/Public/ResourceLimits.h>
#include <glslang/Public/ShaderLang.h>
#include <SPIRV/GlslangToSpv.h>
#include <spirv-tools/optimizer.hpp>

using Words = std::vector<unsigned>;
using Op = spv::Op;

static Words compile(EShLanguage stage, const char* source, bool debug = false) {
  glslang::TShader shader(stage);
  shader.setStrings(&source, 1);
  shader.setEnvTarget(glslang::EShTargetSpv, glslang::EShTargetSpv_1_0);
  const auto flags = static_cast<EShMessages>(EShMsgSpvRules | EShMsgVulkanRules);
  assert(shader.parse(GetDefaultResources(), 450, ECoreProfile, false, true, flags));
  glslang::TProgram program;
  program.addShader(&shader);
  assert(program.link(flags));
  Words raw;
  glslang::SpvOptions options;
  options.generateDebugInfo = debug;
  options.stripDebugInfo = false;
  glslang::GlslangToSpv(*program.getIntermediate(stage), raw, &options);
  if (debug) return raw;
  options.stripDebugInfo = true;
  Words linked, candidate = raw;
  glslang::GlslangToSpv(*program.getIntermediate(stage), linked, &options);
  assert(dolphin_web::strip_glsl_names(candidate));
  assert(candidate == linked);
  return raw;
}

static void compare(Words words) {
  spvtools::Optimizer optimizer(SPV_ENV_VULKAN_1_0);
  optimizer.RegisterPass(spvtools::CreateStripDebugInfoPass());
  Words expected;
  spvtools::OptimizerOptions options;
  options.set_run_validator(false);  // The upstream glslang bridge validates separately.
  assert(optimizer.Run(words.data(), words.size(), &expected, options));
  assert(words != expected);
  assert(dolphin_web::strip_glsl_names(words));
  assert(words == expected);
}

static void reject(Words words) {
  const auto original = words;
  assert(!dolphin_web::strip_glsl_names(words));
  assert(words == original);
}

int main() {
  assert(glslang::InitializeProcess());
  const auto vertex = compile(EShLangVertex, R"(#version 450 core
    layout(location = 0) in vec4 position;
    layout(set = 0, binding = 0) uniform Scene { mat4 transform; };
    void main() { gl_Position = transform * position; return; }
  )");
  compare(vertex);
  auto gap = vertex;
  gap[3] += 2;
  compare(gap);
  compare(compile(EShLangFragment, R"(#version 450 core
    #extension GL_EXT_samplerless_texture_functions : require
    layout(location = 0) out vec4 pixel;
    layout(set = 1, binding = 0) uniform texture2DArray colors;
    void main() { pixel = clamp(texelFetch(colors, ivec3(gl_FragCoord.xy, 0), 0), 0.0, 1.0); }
  )"));
  compare(compile(EShLangCompute, R"(#version 450 core
    layout(local_size_x = 1) in;
    void main() {}
  )"));

  reject(compile(EShLangCompute, "#version 450 core\nvoid main() {}", true));
  auto foreign = vertex;
  const auto import = std::find(foreign.begin() + 5, foreign.end(),
                                (6u << 16) | static_cast<unsigned>(Op::OpExtInstImport));
  assert(import != foreign.end() && foreign.end() - import >= 6);
  import[2] ^= 1;
  reject(foreign);
  reject({});
  for (unsigned index : {0, 1, 2, 3, 4}) {
    auto changed = vertex;
    changed[index] = 1;
    reject(changed);
  }
  for (auto op : {Op::OpString, Op::OpLine, Op::OpNop, Op::OpExtension, Op::OpModuleProcessed,
                  Op::OpName, Op::OpExtInstImport, Op::OpSource, Op::OpTypeInt}) {
    auto changed = vertex;
    changed.push_back(0x10000 | static_cast<unsigned>(op));
    reject(changed);
  }
  auto invalid = vertex;
  invalid.back() = 0;
  reject(invalid);
  invalid.back() = 0xffff0000;
  reject(invalid);
  glslang::FinalizeProcess();
}
