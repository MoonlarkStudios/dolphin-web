// Use the same headless GPU configuration in the integration test and timings.
export function chromiumOptions({softwareGL = false} = {}) {
  const args = ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
  if (softwareGL) args.push('--enable-unsafe-swiftshader');
  else if (process.env.DOLPHIN_LINUX_GPU === '1') {
    args.push('--enable-gpu', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
      '--disable-features=Vulkan', '--use-angle=vulkan', '--disable-vulkan-surface');
  }
  return {channel:'chromium', chromiumSandbox:true, args};
}

export async function requireHardware(browser, webgpu) {
  const {gpu} = await (await browser.newBrowserCDPSession()).send('SystemInfo.getInfo');
  if (gpu.featureStatus.gpu_compositing !== 'enabled' || (webgpu && gpu.featureStatus.webgpu !== 'enabled'))
    throw Error('Hardware acceleration unavailable');
}
