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
add_retroarch(dolphin_emulatorjs "${out}" "${frontend}" "${entrypoint}" "${interpreter}" ${sources})
target_compile_definitions(dolphin_emulatorjs PRIVATE DOLPHIN_WEB_REGION_RUNTIME=1)
target_include_directories(dolphin_emulatorjs PRIVATE "${RETRO_ROOT}/compiler/runtime")
target_compile_options(dolphin_emulatorjs PRIVATE
  -UDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=1)

# The lab uses the ordinary frontend ABI but a versioned translation
# trailer. Keep its staged interpreter, response and link outputs separate.
if(DOLPHIN_WEB_BUILD_PROBES)
  set(lab "${out}/direct")
  set_source_files_properties("${lab}/CachedInterpreter.cpp" PROPERTIES GENERATED TRUE)
  add_retroarch(dolphin_lab_direct "${lab}" "${lab}/frontend.rsp"
    "${entrypoint}" "${lab}/CachedInterpreter.cpp" ${sources})
  target_compile_definitions(dolphin_lab_direct PRIVATE
    DOLPHIN_WEB_REGION_RUNTIME=1 DOLPHIN_WEB_LAB_ANALYSIS=1)
  target_include_directories(dolphin_lab_direct PRIVATE "${RETRO_ROOT}/compiler/runtime")
  target_compile_options(dolphin_lab_direct PRIVATE
    -UDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=1)
endif()
