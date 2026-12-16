# Share Dolphin's build settings, embedded assets and JIT with the standalone
# build. Neither frontend adapter belongs in this source list.
function(add_browser_host target directory)
  add_web_executable(${target} ${ARGN}
    "${RETRO_ROOT}/engine/engine.cpp" "${RETRO_ROOT}/engine/dolphin.cpp"
    "${RETRO_ROOT}/browser/bindings.cpp")
  target_compile_definitions(${target} PRIVATE DOLPHIN_BROWSER_CLOCK)
  set_target_properties(${target} PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${directory}"
    OUTPUT_NAME engine LINK_OPTIONS "${standalone_options}")
  target_link_options(${target} PRIVATE "-sJSPI=1"
    "-sJSPI_EXPORTS=['browser_boot','browser_save','browser_load','browser_stop']")
endfunction()

add_browser_host(dolphin_browser "${RETRO_ROOT}/libretro-build/browser" "${DOLPHIN_WASM_CORE_SOURCE}")

function(add_browser_probe target directory)
  add_browser_host(${target} "${RETRO_ROOT}/libretro-build/${directory}" "${probe}" "${interpreter}")
  target_link_options(${target} PRIVATE --emit-symbol-map)
  target_compile_definitions(${target} PRIVATE DOLPHIN_GUEST_PROFILE ${ARGN})
  target_include_directories(${target} PRIVATE "${RETRO_ROOT}/test")
endfunction()

add_browser_probe(dolphin_browser_probe browser-probe)
add_browser_probe(dolphin_browser_block browser-probe-block DOLPHIN_GUEST_VARIANT)
add_browser_probe(dolphin_browser_exit browser-probe-exit DOLPHIN_GUEST_VARIANT DOLPHIN_GUEST_FAST_EXIT=1)
add_browser_probe(dolphin_browser_both browser-probe-both DOLPHIN_GUEST_VARIANT DOLPHIN_GUEST_FAST_EXIT=1)
foreach(target IN ITEMS dolphin_browser_block dolphin_browser_both)
  target_compile_options(${target} PRIVATE
    -UDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=1)
endforeach()
