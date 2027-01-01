import { HomePage } from "./pages/home";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { SiteLocaleProvider, SiteLocaleScope, SiteThemeProvider } from "./ui";
import { setStringsLocale } from "./lib/strings";
import { Header } from "./components/header";
import { Footer } from "./components/footer";
import { RsiApiPage } from "./pages/rsi-api";

export function App() {
  return (
    <SiteThemeProvider>
      <SiteLocaleProvider onLocale={setStringsLocale}>
        <SiteLocaleScope>
          <BrowserRouter basename={import.meta.env.BASE_URL}>
            <div className="flex min-h-svh flex-col">
              <Header />
              <main className="flex-1">
                <Routes>
                  <Route path="/" element={<HomePage />} />
                  <Route
                    path="/rsi-api"
                    element={
                      <>
                        <RsiApiPage />
                        <Footer />
                      </>
                    }
                  />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </main>
            </div>
          </BrowserRouter>
        </SiteLocaleScope>
      </SiteLocaleProvider>
    </SiteThemeProvider>
  );
}
