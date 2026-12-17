# Called from enable_retro after the pinned Dolphin targets exist.
set(out "${RETRO_ROOT}/emulatorjs-build")
get_target_property(sources dolphin_web_core SOURCES)
get_target_property(libraries dolphin_web_core LINK_LIBRARIES)
get_target_property(options dolphin_web_core LINK_OPTIONS)
if(NOT "${DOLPHIN_WASM_CORE_SOURCE}" IN_LIST sources OR NOT "core" IN_LIST libraries)
  message(FATAL_ERROR "Review the pinned Dolphin web target before upgrading")
endif()
function(add_web_executable target)
  add_executable(${target} EXCLUDE_FROM_ALL ${ARGN})
  target_link_libraries(${target} PRIVATE ${libraries})
  foreach(property IN ITEMS COMPILE_DEFINITIONS COMPILE_OPTIONS INCLUDE_DIRECTORIES LINK_DEPENDS
                            CXX_STANDARD CXX_STANDARD_REQUIRED CXX_EXTENSIONS)
    get_property(value TARGET dolphin_web_core PROPERTY ${property})
    if(NOT "${value}" STREQUAL "")
      set_property(TARGET ${target} PROPERTY ${property} "${value}")
    endif()
  endforeach()
  get_target_property(core_dir dolphin_web_core SOURCE_DIR)
  get_directory_property(definitions DIRECTORY "${core_dir}" COMPILE_DEFINITIONS)
  target_compile_definitions(${target} PRIVATE ${definitions})
endfunction()

# Override only the hosting environment. Preserve the embedded system data,
# JIT, thread pool, platform ports and memory limits from the Dolphin build.
foreach(setting IN ITEMS EXPORT_NAME EXPORT_ES6 ENVIRONMENT EXPORTED_FUNCTIONS EXPORTED_RUNTIME_METHODS JSPI_EXPORTS)
  set(matches "${options}")
  list(FILTER matches INCLUDE REGEX "^-s${setting}=")
  list(LENGTH matches count)
  if(NOT count EQUAL 1)
    message(FATAL_ERROR "Expected one Dolphin setting for ${setting}")
  endif()
  list(REMOVE_ITEM options ${matches})
endforeach()
if(NOT "${DOLPHIN_WASM_JIT_CACHE_PRE_JS}" IN_LIST options)
  message(FATAL_ERROR "Unexpected upstream JIT setup")
endif()
# The classic Emscripten shell needs a semicolon before the JIT IIFE.
file(READ "${DOLPHIN_WASM_JIT_CACHE_PRE_JS}" jit)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${DOLPHIN_WASM_JIT_CACHE_PRE_JS}")
file(GENERATE OUTPUT "${out}/jit.js" CONTENT ";\n${jit}")
list(REMOVE_ITEM options "--pre-js" "${DOLPHIN_WASM_JIT_CACHE_PRE_JS}")
set(frontend "${out}/emulatorjs.rsp")
# __FILE__ in the staged interpreter must be independent of the checkout.
set(archive_path_map "-ffile-prefix-map=${RETRO_ROOT}=dolphin-web")
function(add_retroarch target directory response)
  add_web_executable(${target} ${ARGN})
  target_compile_options(${target} PRIVATE "${archive_path_map}")
  set_target_properties(${target} PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${directory}" OUTPUT_NAME dolphin_libretro LINK_OPTIONS "${options}")
  target_link_options(${target} PRIVATE "--pre-js" "${out}/jit.js" "@${response}")
  set_property(TARGET ${target} APPEND PROPERTY LINK_DEPENDS
    "${response}" "${out}/jit.js" "${RETRO_ROOT}/emulatorjs/startup.js")
endfunction()

# Resolve the shared interpreter before the core archive. The regular
# worker excludes test entrypoints and includes no profiling headers.
set(guest "${out}/guest")
set(interpreter "${guest}/CachedInterpreter.cpp")
set_source_files_properties("${interpreter}" PROPERTIES GENERATED TRUE)
set(entrypoint "${guest}/dolphin_web_core.cpp")
get_filename_component(upstream "${DOLPHIN_WASM_CORE_SOURCE}" DIRECTORY)
set_source_files_properties("${entrypoint}" PROPERTIES GENERATED TRUE
  INCLUDE_DIRECTORIES "${upstream}")
list(REMOVE_ITEM sources "${DOLPHIN_WASM_CORE_SOURCE}")
set(probe "${entrypoint}")
add_retroarch(dolphin_emulatorjs "${out}" "${frontend}" "${entrypoint}" "${interpreter}" ${sources})
target_compile_definitions(dolphin_emulatorjs PRIVATE DOLPHIN_WEB_REGION_RUNTIME=1)
target_include_directories(dolphin_emulatorjs PRIVATE "${RETRO_ROOT}/compiler/runtime")
target_compile_options(dolphin_emulatorjs PRIVATE
  -UDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=1)

# Isolate test instrumentation in separate targets. Let Ninja track the
# adapter, headers and archives on every build, including profile-only runs.
function(add_guest_worker target directory response)
  add_retroarch(${target} "${directory}" "${response}" "${probe}" "${interpreter}" ${sources})
  target_compile_definitions(${target} PRIVATE DOLPHIN_GUEST_PROFILE)
  target_include_directories(${target} PRIVATE "${RETRO_ROOT}/test")
endfunction()
add_guest_worker(dolphin_guest_linked "${guest}" "${frontend}")

# Optional comparisons. Keep the transition counters out of BOTH timed
# executables. The fork supplies the direct callback arm and its inline hint.
add_guest_worker(dolphin_guest_direct "${guest}/direct" "${frontend}")
target_compile_options(dolphin_guest_direct PRIVATE
  -UDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=1)
add_guest_worker(dolphin_guest_transitions "${guest}/transitions" "${frontend}")
target_compile_definitions(dolphin_guest_transitions PRIVATE DOLPHIN_GUEST_TRANSITIONS)

# Take the switches from the matching direct build, including its guest
# clock and picture hooks. RetroArch still owns the frontend timer and loop.
function(add_retroarch_probe name base response)
  set(direct dolphin_browser_${base})
  set(target dolphin_guest_${name})
  add_guest_worker(${target} "${guest}/${name}" "${guest}/${response}.rsp")
  get_target_property(flags ${direct} COMPILE_DEFINITIONS)
  list(FILTER flags INCLUDE REGEX "^DOLPHIN_(GUEST_|BROWSER_CLOCK)")
  target_compile_definitions(${target} PRIVATE DOLPHIN_GUEST_RETROARCH ${flags})
  get_target_property(opts ${direct} COMPILE_OPTIONS)
  # Replacing the worker's options must preserve the archive path map.
  set_property(TARGET ${target} PROPERTY COMPILE_OPTIONS ${opts} "${archive_path_map}")
endfunction()

function(add_guest_standalone target directory)
  add_web_executable(${target} "${probe}" ${ARGN})
  target_include_directories(${target} PRIVATE "${RETRO_ROOT}/test")
  set_target_properties(${target} PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${directory}" OUTPUT_NAME dolphin-core-upstream LINK_OPTIONS "${standalone_options}")
  target_link_options(${target} PRIVATE --emit-symbol-map)
endfunction()
add_guest_standalone(dolphin_guest_standalone "${guest}")
function(add_guest_variant name feature)
  add_guest_standalone(dolphin_guest_${name} "${guest}/${name}" "${interpreter}")
  target_compile_definitions(dolphin_guest_${name} PRIVATE DOLPHIN_GUEST_VARIANT ${feature}=1)
endfunction()
add_guest_variant(fast DOLPHIN_GUEST_FAST_EXIT)
add_guest_variant(swap DOLPHIN_GUEST_ROTATE_SWAP)
add_guest_variant(fp DOLPHIN_GUEST_DIRECT_FP)
add_guest_variant(guard DOLPHIN_GUEST_FP_GUARD)
add_guest_variant(fallback DOLPHIN_GUEST_FP_FALLBACK)
add_guest_variant(regions DOLPHIN_GUEST_REGIONS)
